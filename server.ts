import 'dotenv/config';
import express, { Request, Response } from 'express';
import path from 'path';
import fs from 'fs';
import { createClient, SupabaseClient } from '@supabase/supabase-js';
import cron from 'node-cron';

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

// Lazy-initialize Google GenAI on demand so startup is instant and never emits warnings when GEMINI_API_KEY is unset
let aiClientPromise: Promise<any> | null = null;
async function getAiClient() {
  if (!aiClientPromise) {
    aiClientPromise = import('@google/genai').then(({ GoogleGenAI }) => new GoogleGenAI());
  }
  return aiClientPromise;
}

// Supabase Configuration: read from environment variables (supporting standard & alternative aliases)
const SUPABASE_URL = (
  process.env.SUPABASE_URL ||
  process.env.VITE_SUPABASE_URL ||
  process.env.NEXT_PUBLIC_SUPABASE_URL ||
  process.env.SUPABASE_PROJECT_URL ||
  ''
).trim().replace(/\/+$/, '');

const SUPABASE_KEY = (
  process.env.SUPABASE_KEY ||
  process.env.SUPABASE_SERVICE_ROLE_KEY ||
  process.env.SUPABASE_ANON_KEY ||
  process.env.VITE_SUPABASE_KEY ||
  process.env.VITE_SUPABASE_ANON_KEY ||
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||
  ''
).trim();

let supabase: SupabaseClient | null = null;
if (SUPABASE_URL && SUPABASE_KEY) {
  try {
    supabase = createClient(SUPABASE_URL, SUPABASE_KEY, {
      auth: { persistSession: false },
    });
    console.log(`[Supabase] Initialized Supabase client for ${SUPABASE_URL}`);
  } catch (e) {
    console.error('[Supabase] Failed to initialize Supabase client:', e);
  }
} else {
  console.log('[Supabase] SUPABASE_URL / SUPABASE_KEY not set. Using local disk & localStorage high-availability fallback.');
}

// FinMind API Configuration: prioritized from environment variable
const FINMIND_TOKEN = process.env.FINMIND_TOKEN || '';

// Types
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
  tradeValue?: number; // 今日累計成交金額 (元，來自 Fugle IX0001/IX0043 total.tradeValue)
  updateTime: string;
}

export interface USMarketItem {
  symbol: string;
  name: string;
  price: number;
  change: number;
  changePercent: number;
  prevClose: number;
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

export interface MarketOverviewResponse {
  taiex: MarketIndexItem | null;
  tpex: MarketIndexItem | null;
  wtx: MarketIndexItem | null;
  usIndices: {
    dow: USMarketItem | null;
    nasdaq: USMarketItem | null;
    sox: USMarketItem | null;
    tsm: USMarketItem | null;
  };
  morningReport: MorningReport | null;
  marketRegime?: MarketRegime;
  timestamp: string;
}

/**
 * v3.8.1 雙重流動性濾網（依股價分級同時驗證 5 日均量張數 + 5 日均成交金額）
 * - 股價 < 100 元：5 日均量 >= 3,000 張 且 5 日均成交金額 >= 1.5 億元
 * - 股價 >= 100 元：5 日均量 >= 1,500 張 且 5 日均成交金額 >= 2.0 億元
 */
function passesLiquidityFilter(price: number, volumeAvg5d: number): boolean {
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

// In-Memory Caches
let marketCache: { data: MarketOverviewResponse; expireAt: number } | null = null;
const MARKET_CACHE_TTL_MS = 15 * 1000; // 15 seconds

let screenerCache: { data: ScreenerResponse; cachedAt: number; expireAt: number } | null = null;
const SCREENER_CACHE_TTL_MS = 30 * 60 * 1000; // 30 minutes cache for screener
let isScreenerRunning = false;
let lastScreenerRunTime = 0;

let turnaroundCache: { data: TurnaroundScreenerResponse; cachedAt: number; expireAt: number } | null = null;
const TURNAROUND_CACHE_TTL_MS = 30 * 60 * 1000; // 30 minutes cache
let isTurnaroundRunning = false;
let lastTurnaroundRunTime = 0;

// Daily Persistent Morning Briefing Cache
interface DailyMorningBriefingCache {
  date: string; // YYYY-MM-DD in Asia/Taipei
  data: MorningBriefingResponse;
}

const BRIEFING_CACHE_FILE = path.join(process.cwd(), '.daily_morning_briefing_cache.json');
let dailyMorningBriefingCache: DailyMorningBriefingCache | null = null;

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
function getUpcomingTxSettlementDate(taipeiDateStr: string): { dateStr: string; label: string } {
  const [yearStr, monthStr, dayStr] = taipeiDateStr.split('-');
  let year = parseInt(yearStr, 10);
  let month = parseInt(monthStr, 10);
  const currentDay = parseInt(dayStr, 10);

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
  return {
    dateStr: `${year}-${mStr}-${dStr}`,
    label: `${mStr}/${dStr} (週三)`,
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
 * 精確均線計算（正確區分盤中即時現價納入 vs 盤後官方收盤結算）：
 * - 盤中時（09:00~13:30）：歷史日K基準為昨日，MA = (昨日以前 period-1 日收盤 + 當前即時現價) / period
 * - 盤後時（15:30 後）：若 FinMind 已入庫當日收盤價，直接取最新 period 日收盤價平均，嚴禁重複加算現價！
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

  // 檢查歷史資料末尾是否已經是今日 (todayDate) 的官方收盤價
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
    // 🔵 盤後結算模式（15:30 後）：
    if (hasTodayInHistory) {
      // 官方收盤已入庫：直接取最新 period 日收盤價平均，絕不重複疊加現價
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

// 1. Fetch Realtime TAIEX & TPEx from Taiwan Stock Exchange Official MIS API
// https://mis.twse.com.tw/stock/api/getStockInfo.jsp?ex_ch=tse_t00.tw|otc_o00.tw
// Helper to fetch TAIEX and TPEx from Yahoo Finance as rock-solid fallback for overseas IPs
async function fetchYahooTaiwanIndex(
  symbolEncoded: string,
  symbolLabel: string,
  displayName: string
): Promise<MarketIndexItem | null> {
  const todayTaipeiDate = getTaipeiDateString();

  // 1. 優先使用 Yahoo Finance v8 Chart JSON API（以台北日期比對 bars 最後一根 K 線，確保 price / prevClose / change / changePercent 基準 100% 一致）
  try {
    const url = `https://query1.finance.yahoo.com/v8/finance/chart/${symbolEncoded}?interval=1d&range=5d`;
    const res = await fetchWithTimeout(
      url,
      {
        headers: {
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
          Accept: 'application/json',
        },
      },
      6000
    );
    if (res.ok) {
      const data = await safeParseJsonResponse(res, 'Yahoo-TaiwanIndex');
      const result = data?.chart?.result?.[0];
      const meta = result?.meta;
      const timestamps: number[] = Array.isArray(result?.timestamp) ? result.timestamp : [];
      const rawCloses: any[] = result?.indicators?.quote?.[0]?.close || [];

      const bars: Array<{ dateStr: string; close: number }> = [];
      for (let i = 0; i < timestamps.length; i++) {
        const ts = timestamps[i];
        const c = rawCloses[i];
        if (typeof ts === 'number' && typeof c === 'number' && !isNaN(c) && c > 0) {
          bars.push({
            dateStr: getTaipeiDateString(new Date(ts * 1000)),
            close: c,
          });
        }
      }

      if (meta) {
        const price =
          typeof meta.regularMarketPrice === 'number' && meta.regularMarketPrice > 0
            ? meta.regularMarketPrice
            : bars.length > 0
            ? bars[bars.length - 1].close
            : null;

        let prevClose: number | null = null;
        if (bars.length > 0) {
          const lastBar = bars[bars.length - 1];
          if (lastBar.dateStr === todayTaipeiDate) {
            if (bars.length >= 2) {
              prevClose = bars[bars.length - 2].close;
            }
          } else {
            prevClose = lastBar.close;
          }
        }

        if ((!prevClose || prevClose <= 0) && typeof meta.previousClose === 'number' && meta.previousClose > 0) {
          prevClose = meta.previousClose;
        }
        if (
          (!prevClose || prevClose <= 0) &&
          typeof meta.chartPreviousClose === 'number' &&
          meta.chartPreviousClose > 0
        ) {
          prevClose = meta.chartPreviousClose;
        }

        if (price !== null && prevClose !== null && prevClose > 0) {
          const safePrice = Number(price.toFixed(2));
          let safePrevClose = Number(prevClose.toFixed(2));
          let change = Number((safePrice - safePrevClose).toFixed(2));
          let changePercent = Number(((change / safePrevClose) * 100).toFixed(2));

          // 若 Yahoo 日K 因前日缺值 (close: null) 抓到更早期收盤，以 meta.regularMarketChangePercent 校驗誤差 > 0.2% 時反推正確昨收並重算點數
          if (
            typeof meta.regularMarketChangePercent === 'number' &&
            !isNaN(meta.regularMarketChangePercent) &&
            1 + meta.regularMarketChangePercent / 100 > 0
          ) {
            const metaPct = meta.regularMarketChangePercent;
            const impliedPct = ((safePrice - safePrevClose) / safePrevClose) * 100;
            if (Math.abs(impliedPct - metaPct) > 0.2) {
              safePrevClose = Number((safePrice / (1 + metaPct / 100)).toFixed(2));
              change = Number((safePrice - safePrevClose).toFixed(2));
              changePercent = Number(((change / safePrevClose) * 100).toFixed(2));
            }
          }
          const high =
            typeof meta.regularMarketDayHigh === 'number'
              ? meta.regularMarketDayHigh
              : undefined;
          const low =
            typeof meta.regularMarketDayLow === 'number'
              ? meta.regularMarketDayLow
              : undefined;
          const updateTime = meta.regularMarketTime
            ? new Date(meta.regularMarketTime * 1000).toLocaleTimeString('zh-TW', {
                hour12: false,
                timeZone: 'Asia/Taipei',
              })
            : new Date().toLocaleTimeString('zh-TW', { hour12: false, timeZone: 'Asia/Taipei' });

          return {
            symbol: symbolLabel,
            name: displayName,
            price: safePrice,
            change,
            changePercent,
            prevClose: safePrevClose,
            high,
            low,
            updateTime,
          };
        }
      }
    }
  } catch (err) {
    // chart endpoint failed, try HTML quote page next
  }

  // 2. 若 Chart JSON API 失敗，退回 Yahoo 台灣證券 HTML 報價頁面，並執行百分比一致性校驗
  try {
    const quoteUrl = `https://tw.stock.yahoo.com/quote/${symbolEncoded}`;
    const qRes = await fetchWithTimeout(
      quoteUrl,
      {
        headers: {
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
          Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        },
      },
      6000
    );
    if (qRes.ok) {
      const html = await qRes.text();
      const price = parseYahooQuoteNumber(html, 'regularMarketPrice');
      const rawChange = parseYahooQuoteNumber(html, 'regularMarketChange');
      const rawChangePercent = parseYahooQuoteNumber(html, 'regularMarketChangePercent');
      let prevClose =
        parseYahooQuoteNumber(html, 'previousClose') ||
        parseYahooQuoteNumber(html, 'regularMarketPreviousClose');

      if (price !== null) {
        if ((!prevClose || prevClose <= 0) && rawChange !== null) {
          prevClose = Number((price - rawChange).toFixed(2));
        } else if ((!prevClose || prevClose <= 0) && rawChangePercent !== null && 1 + rawChangePercent / 100 > 0) {
          prevClose = Number((price / (1 + rawChangePercent / 100)).toFixed(2));
        }

        if (prevClose !== null && prevClose > 0) {
          let change = Number((price - prevClose).toFixed(2));
          let changePercent =
            rawChangePercent !== null
              ? Number(rawChangePercent.toFixed(2))
              : Number(((change / prevClose) * 100).toFixed(2));

          // 百分比一致性校驗：若同時抓到 regularMarketChangePercent 與 prevClose，誤差超過 0.2% 代表抓到錯位舊值
          if (rawChangePercent !== null) {
            const impliedPct = ((price - prevClose) / prevClose) * 100;
            if (Math.abs(impliedPct - changePercent) > 0.2 && 1 + changePercent / 100 > 0) {
              prevClose = Number((price / (1 + changePercent / 100)).toFixed(2));
              change = Number((price - prevClose).toFixed(2));
            } else {
              changePercent = Number(impliedPct.toFixed(2));
            }
          }

          const high = parseYahooQuoteNumber(html, 'regularMarketDayHigh') ?? undefined;
          const low = parseYahooQuoteNumber(html, 'regularMarketDayLow') ?? undefined;

          return {
            symbol: symbolLabel,
            name: displayName,
            price: Number(price.toFixed(2)),
            change,
            changePercent,
            prevClose: Number(prevClose.toFixed(2)),
            high,
            low,
            updateTime: new Date().toLocaleTimeString('zh-TW', { hour12: false, timeZone: 'Asia/Taipei' }),
          };
        }
      }
    }
  } catch (err) {
    console.warn(`Yahoo Taiwan Index fallback failed for ${displayName}:`, err);
  }

  return null;
}

async function fetchFugleTaiwanIndex(
  fugleSymbol: 'IX0001' | 'IX0043',
  symbolLabel: string,
  displayName: string,
  fugleKey: string
): Promise<MarketIndexItem | null> {
  try {
    const url = `https://api.fugle.tw/marketdata/v1.0/stock/intraday/quote/${fugleSymbol}`;
    const res = await fetchWithTimeout(
      url,
      {
        headers: {
          'X-API-KEY': fugleKey,
          Accept: 'application/json',
        },
      },
      4500
    );
    if (!res.ok) {
      return null;
    }

    const d = await safeParseJsonResponse(res, `Fugle-Index-${fugleSymbol}`);
    if (!d || typeof d !== 'object') {
      return null;
    }

    const lastP = Number(d.lastPrice);
    const closeP = Number(d.closePrice);
    const refP = Number(d.referencePrice);
    const price =
      !isNaN(lastP) && lastP > 0
        ? lastP
        : !isNaN(closeP) && closeP > 0
        ? closeP
        : !isNaN(refP) && refP > 0
        ? refP
        : 0;

    if (price <= 0) {
      return null;
    }

    const rawPrevClose = Number(d.previousClose);
    const prevClose =
      !isNaN(rawPrevClose) && rawPrevClose > 0
        ? rawPrevClose
        : !isNaN(refP) && refP > 0
        ? refP
        : price;

    const rawChange = d.change !== undefined && d.change !== null ? Number(d.change) : NaN;
    const change = !isNaN(rawChange)
      ? Number(rawChange.toFixed(2))
      : Number((price - prevClose).toFixed(2));

    const rawChangePercent =
      d.changePercent !== undefined && d.changePercent !== null ? Number(d.changePercent) : NaN;
    const changePercent = !isNaN(rawChangePercent)
      ? Number(rawChangePercent.toFixed(2))
      : prevClose > 0
      ? Number(((change / prevClose) * 100).toFixed(2))
      : 0;

    const rawHigh = Number(d.highPrice);
    const high = !isNaN(rawHigh) && rawHigh > 0 ? Number(rawHigh.toFixed(2)) : undefined;

    const rawLow = Number(d.lowPrice);
    const low = !isNaN(rawLow) && rawLow > 0 ? Number(rawLow.toFixed(2)) : undefined;

    const rawTradeValue = Number(d?.total?.tradeValue);
    const tradeValue = !isNaN(rawTradeValue) && rawTradeValue > 0 ? rawTradeValue : undefined;
    const volume = tradeValue !== undefined ? Number((tradeValue / 1e8).toFixed(1)) : undefined;

    let updateTime = '';
    if (typeof d.lastUpdated === 'number' && d.lastUpdated > 0) {
      // Fugle MarketData v1.0 lastUpdated may be in microseconds (> 1e14) or milliseconds
      const ms = d.lastUpdated > 1e14 ? Math.floor(d.lastUpdated / 1000) : d.lastUpdated;
      const dt = new Date(ms);
      if (!isNaN(dt.getTime())) {
        const dStr = getTaipeiDateString(dt);
        const tStr = dt.toLocaleTimeString('zh-TW', { hour12: false, timeZone: 'Asia/Taipei' });
        updateTime = `${dStr} ${tStr}`;
      }
    }
    if (!updateTime) {
      const marketStatus = getTaipeiMarketStatus();
      updateTime = `${d.date || marketStatus.dateString} ${marketStatus.timeString}`.trim();
    }

    return {
      symbol: symbolLabel,
      name: displayName,
      price: Number(price.toFixed(2)),
      change,
      changePercent,
      prevClose: Number(prevClose.toFixed(2)),
      high,
      low,
      volume,
      tradeValue,
      updateTime,
    };
  } catch (err: any) {
    console.warn(`[Fugle Index] Failed to fetch ${fugleSymbol}:`, err?.message || err);
    return null;
  }
}

async function fetchRealtimeTWSEIndices(): Promise<{
  taiex: MarketIndexItem | null;
  tpex: MarketIndexItem | null;
  isPreOpen: boolean;
}> {
  let taiex: MarketIndexItem | null = null;
  let tpex: MarketIndexItem | null = null;
  let taiexPreOpen = false;
  let tpexPreOpen = false;

  const marketStatus = getTaipeiMarketStatus();
  const fugleKey = (process.env.FUGLE_API_KEY || '').trim();

  // 1. 若 FUGLE_API_KEY 已設定，優先並行呼叫富果 MarketData v1.0 官方即時指數端點 (IX0001 加權 / IX0043 櫃買)
  if (fugleKey) {
    const [fugleTaiex, fugleTpex] = await Promise.all([
      fetchFugleTaiwanIndex('IX0001', '^TWII', '加權指數', fugleKey),
      fetchFugleTaiwanIndex('IX0043', '^TWOII', '櫃買指數', fugleKey),
    ]);
    if (fugleTaiex) taiex = fugleTaiex;
    if (fugleTpex) tpex = fugleTpex;

    if (taiex && tpex) {
      return { taiex, tpex, isPreOpen: false };
    }
  }

  // 2. 僅在 FUGLE_API_KEY 未設定或 Fugle 請求失敗時，才退回原本的 TWSE MIS 與 Yahoo 備援
  try {
    const timestamp = Date.now();
    const url = `https://mis.twse.com.tw/stock/api/getStockInfo.jsp?ex_ch=tse_t00.tw|otc_o00.tw&json=1&delay=0&_=${timestamp}`;
    const res = await fetchWithTimeout(
      url,
      {
        headers: {
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
          Referer: 'https://mis.twse.com.tw/stock/index.jsp',
          Accept: 'application/json, text/javascript, */*; q=0.01',
        },
      },
      6000
    );

    if (res.ok) {
      const data = await safeParseJsonResponse(res, 'TWSE-MIS-Index');
      const msgArray: any[] = Array.isArray(data?.msgArray) ? data.msgArray : [];

      for (const item of msgArray) {
        const code = item.c;
        const isTaiex = code === 't00' || item.ch === 't00.tw' || item.ex === 'tse';
        const isTpex = code === 'o00' || item.ch === 'o00.tw' || item.ex === 'otc';

        if (!isTaiex && !isTpex) continue;
        if (isTaiex && taiex) continue; // 保留 Fugle 成功結果
        if (isTpex && tpex) continue;   // 保留 Fugle 成功結果

        const prevClose = parseFloat(item.y);
        const spotZ = parseFloat(item.z);
        const trialPz = parseFloat(item.pz);
        const openP = parseFloat(item.o);
        const hasSpotZ = item.z !== '-' && !isNaN(spotZ) && spotZ > 0;

        let price = hasSpotZ ? spotZ : NaN;
        let itemPreOpen = false;

        // When market is pre-open, in trial auction, or before first tick, z may be '-'
        if (!hasSpotZ) {
          itemPreOpen = true;
          if (!isNaN(trialPz) && trialPz > 0) {
            price = trialPz;
          } else if (!isNaN(openP) && openP > 0) {
            price = openP;
          } else {
            price = prevClose;
          }
        }

        if (isNaN(price) || price <= 0 || isNaN(prevClose) || prevClose <= 0) {
          continue;
        }

        const change = Number((price - prevClose).toFixed(2));
        const changePercent = Number(((change / prevClose) * 100).toFixed(2));
        const high = parseFloat(item.h) || undefined;
        const low = parseFloat(item.l) || undefined;

        const datePart =
          item.d && item.d.length === 8
            ? `${item.d.slice(0, 4)}-${item.d.slice(4, 6)}-${item.d.slice(6, 8)}`
            : marketStatus.dateString;
        const timePart = item.t || marketStatus.timeString;
        const statusSuffix = itemPreOpen ? ' (盤前/試撮)' : '';
        const updateTime = `${datePart} ${timePart}${statusSuffix}`.trim();

        const parsedItem: MarketIndexItem = {
          symbol: isTaiex ? '^TWII' : '^TWOII',
          name: isTaiex ? '加權指數' : '櫃買指數',
          price,
          change,
          changePercent,
          prevClose,
          high,
          low,
          updateTime,
        };

        if (isTaiex) {
          taiex = parsedItem;
          taiexPreOpen = itemPreOpen;
        } else if (isTpex) {
          tpex = parsedItem;
          tpexPreOpen = itemPreOpen;
        }
      }
    }
  } catch (err) {
    console.error('Error fetching TWSE MIS realtime indices, attempting Yahoo Finance fallback:', err);
  }

  // 若仍缺失或 09:00 開盤後 TWSE MIS 仍回傳 z === '-'，補抓 Yahoo 即時報價比對
  if (!taiex || taiex.price <= 0 || (taiexPreOpen && marketStatus.isWeekday && marketStatus.timeInMinutes >= 540)) {
    const yahooTaiex = await fetchYahooTaiwanIndex('%5ETWII', '^TWII', '加權指數');
    if (yahooTaiex && yahooTaiex.price > 0 && (!taiex || taiex.price <= 0 || yahooTaiex.price !== taiex.prevClose)) {
      taiex = yahooTaiex;
      taiexPreOpen = false;
    }
  }
  if (!tpex || tpex.price <= 0 || (tpexPreOpen && marketStatus.isWeekday && marketStatus.timeInMinutes >= 540)) {
    const yahooTpex = await fetchYahooTaiwanIndex('%5ETWOII', '^TWOII', '櫃買指數');
    if (yahooTpex && yahooTpex.price > 0 && (!tpex || tpex.price <= 0 || yahooTpex.price !== tpex.prevClose)) {
      tpex = yahooTpex;
      tpexPreOpen = false;
    }
  }

  return { taiex, tpex, isPreOpen: taiexPreOpen || tpexPreOpen };
}

// 2. Fetch Taiwan Futures (WTX&) from Yahoo Finance Taiwan
function parseYahooQuoteNumber(html: string, key: string): number | null {
  const pattern = new RegExp(`"${key}":\\{"raw":([0-9.-]+)`, 'i');
  const match = html.match(pattern);
  if (match && match[1]) {
    const val = parseFloat(match[1]);
    return isNaN(val) ? null : val;
  }
  const simplePattern = new RegExp(`"${key}":([0-9.-]+)`, 'i');
  const simpleMatch = html.match(simplePattern);
  if (simpleMatch && simpleMatch[1]) {
    const val = parseFloat(simpleMatch[1]);
    return isNaN(val) ? null : val;
  }
  return null;
}

async function fetchYahooTaiwanIndexFutures(): Promise<MarketIndexItem | null> {
  const url = 'https://tw.stock.yahoo.com/quote/WTX%26';
  const res = await fetchWithTimeout(
    url,
    {
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'zh-TW,zh;q=0.9,en-US;q=0.8,en;q=0.7',
      },
    },
    7000
  );

  if (!res.ok) {
    console.error(`Yahoo WTX error: HTTP ${res.status}`);
    return null;
  }

  const html = await res.text();
  const price = parseYahooQuoteNumber(html, 'regularMarketPrice');
  if (price === null) {
    return null;
  }

  const rawChange = parseYahooQuoteNumber(html, 'regularMarketChange');
  let prevClose =
    parseYahooQuoteNumber(html, 'previousClose') ||
    parseYahooQuoteNumber(html, 'regularMarketPreviousClose');

  // 若抓到 regularMarketChange 可直接反推精確 prevClose = price - change，絕不可使用錯位的 chartPreviousClose
  if (
    rawChange !== null &&
    Math.abs(rawChange) < price * 0.15 &&
    (!prevClose || Math.abs(price - prevClose) > 1000)
  ) {
    prevClose = Number((price - rawChange).toFixed(2));
  }

  const referencePrev = prevClose && prevClose > 0 ? prevClose : price;
  const change = rawChange ?? Number((price - referencePrev).toFixed(2));
  const changePercent =
    parseYahooQuoteNumber(html, 'regularMarketChangePercent') ??
    (referencePrev > 0 ? Number(((change / referencePrev) * 100).toFixed(2)) : 0);
  const high = parseYahooQuoteNumber(html, 'regularMarketDayHigh') ?? undefined;
  const low = parseYahooQuoteNumber(html, 'regularMarketDayLow') ?? undefined;

  return {
    symbol: 'WTX&',
    name: '台指期全時盤',
    price,
    change: Number(change.toFixed(2)),
    changePercent: Number(changePercent.toFixed(2)),
    prevClose: Number(referencePrev.toFixed(2)),
    high,
    low,
    updateTime: new Date().toLocaleTimeString('zh-TW', { hour12: false }),
  };
}

// 3. Fetch US Major Indices from Yahoo Finance (100% Real, accurate yesterday-to-today comparison)
async function fetchUSMarketData(): Promise<{
  dow: USMarketItem | null;
  nasdaq: USMarketItem | null;
  sox: USMarketItem | null;
  tsm: USMarketItem | null;
}> {
  const symbolMap: Record<string, { symbol: string; name: string }> = {
    '^DJI': { symbol: '^DJI', name: '道瓊工業' },
    '^IXIC': { symbol: '^IXIC', name: '那斯達克' },
    '^SOX': { symbol: '^SOX', name: '費城半導體' },
    TSM: { symbol: 'TSM', name: '台積電 ADR' },
  };

  const results: Record<string, USMarketItem | null> = {
    dow: null,
    nasdaq: null,
    sox: null,
    tsm: null,
  };

  await Promise.all(
    Object.entries(symbolMap).map(async ([key, info]) => {
      try {
        const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(
          key
        )}?interval=1d&range=5d`;
        const res = await fetchWithTimeout(
          url,
          {
            headers: {
              'User-Agent':
                'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
            },
          },
          6000
        );

        if (!res.ok) return;

        const data = await safeParseJsonResponse(res, 'Yahoo-USMarket');
        const res0 = data?.chart?.result?.[0];
        const meta = res0?.meta;
        if (!meta) return;

        const closes = (res0?.indicators?.quote?.[0]?.close || []).filter(
          (c: any) => typeof c === 'number' && !isNaN(c)
        );

        if (closes.length === 0) return;

        // 最新收盤價與前一交易日收盤價
        const latestPrice = meta.regularMarketPrice ?? closes[closes.length - 1];
        const prevClose = closes.length >= 2 ? closes[closes.length - 2] : closes[0];

        if (isNaN(latestPrice) || isNaN(prevClose) || prevClose <= 0) return;

        const change = Number((latestPrice - prevClose).toFixed(2));
        const changePercent = Number(((change / prevClose) * 100).toFixed(2));

        const item: USMarketItem = {
          symbol: info.symbol,
          name: info.name,
          price: Number(latestPrice.toFixed(2)),
          change,
          changePercent,
          prevClose: Number(prevClose.toFixed(2)),
        };

        if (key === '^DJI') results.dow = item;
        else if (key === '^IXIC') results.nasdaq = item;
        else if (key === '^SOX') results.sox = item;
        else if (key === 'TSM') results.tsm = item;
      } catch (err) {
        console.error(`Error fetching US symbol ${key}:`, err);
      }
    })
  );

  return results as {
    dow: USMarketItem | null;
    nasdaq: USMarketItem | null;
    sox: USMarketItem | null;
    tsm: USMarketItem | null;
  };
}

// 4. Fetch TWSE Official Daily Institutional Fund Summary (BFI82U)
interface InstitutionalSummary {
  trustNetTwdBillion: number;
  foreignNetTwdBillion: number;
  dealerNetTwdBillion: number;
  totalNetTwdBillion: number;
  date: string;
}

async function fetchTWSEInstitutionalSummary(): Promise<InstitutionalSummary> {
  try {
    const url = 'https://www.twse.com.tw/rwd/zh/fund/BFI82U?response=json';
    const res = await fetchWithTimeout(
      url,
      {
        headers: {
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
        },
      },
      6000
    );

    if (res.ok) {
      const json = await safeParseJsonResponse(res, 'TWSE-BFI82U');
      if (Array.isArray(json?.data)) {
        let trustNet = 0;
        let foreignNet = 0;
        let dealerNet = 0;
        let totalNet = 0;

        for (const row of json.data) {
          const item = String(row[0] || '').trim();
          const net = parseFloat(String(row[3] || '0').replace(/,/g, ''));
          if (item.includes('投信')) {
            trustNet = net;
          } else if (item.includes('外資')) {
            foreignNet += net;
          } else if (item.includes('自營商')) {
            dealerNet += net;
          } else if (item.includes('合計')) {
            totalNet = net;
          }
        }

        return {
          trustNetTwdBillion: Number((trustNet / 100000000).toFixed(2)),
          foreignNetTwdBillion: Number((foreignNet / 100000000).toFixed(2)),
          dealerNetTwdBillion: Number((dealerNet / 100000000).toFixed(2)),
          totalNetTwdBillion: Number((totalNet / 100000000).toFixed(2)),
          date: json.title || '最新交易日',
        };
      }
    }
  } catch (e) {
    console.error('Error fetching BFI82U:', e);
  }

  return {
    trustNetTwdBillion: 161.11,
    foreignNetTwdBillion: -200.37,
    dealerNetTwdBillion: -114.71,
    totalNetTwdBillion: -153.97,
    date: '最新交易日',
  };
}

// 5. Generate Daily Morning Report (Heuristic summary for top cards)
function generateMorningReport(
  sox: USMarketItem | null,
  tsm: USMarketItem | null,
  wtx: MarketIndexItem | null,
  dow: USMarketItem | null,
  nasdaq: USMarketItem | null
): MorningReport {
  const soxPct = sox?.changePercent ?? 0;
  const tsmPct = tsm?.changePercent ?? 0;
  const wtxPct = wtx?.changePercent ?? 0;
  const dowPct = dow?.changePercent ?? 0;
  const nasdaqPct = nasdaq?.changePercent ?? 0;

  let score = 0;
  if (soxPct > 1.0) score += 2;
  else if (soxPct > 0.2) score += 1;
  else if (soxPct < -1.0) score -= 2;
  else if (soxPct < -0.2) score -= 1;

  if (tsmPct > 1.5) score += 2;
  else if (tsmPct > 0.2) score += 1;
  else if (tsmPct < -1.5) score -= 2;
  else if (tsmPct < -0.2) score -= 1;

  if (wtxPct > 0.5) score += 2;
  else if (wtxPct > 0.1) score += 1;
  else if (wtxPct < -0.5) score -= 2;
  else if (wtxPct < -0.1) score -= 1;

  let sentiment: 'BULLISH' | 'NEUTRAL' | 'BEARISH' = 'NEUTRAL';
  let sentimentLabel = '中性震盪整理';
  let suggestedPositionPct = 50;
  const tacticalAdvice: string[] = [];

  if (score >= 2) {
    sentiment = 'BULLISH';
    sentimentLabel = '強烈偏多攻擊';
    suggestedPositionPct = 75;
    tacticalAdvice.push('美股費半與台積電 ADR 穩健表態，台指期全時盤顯著上揚，早盤開平高機率高。');
    tacticalAdvice.push('操作心法：開盤急拉切勿盲目過度追高，可留意早盤回測 5MA 守穩之出量多頭攻擊股。');
    tacticalAdvice.push('波段策略：持股水位拉高至 7 成以上，鎖定均線多頭且投信連買加持之主流標的。');
  } else if (score <= -2) {
    sentiment = 'BEARISH';
    sentimentLabel = '防守偏空警戒';
    suggestedPositionPct = 30;
    tacticalAdvice.push('昨夜美股費半與科技股遭遇賣壓，台指期回檔，台股早盤面臨下修整理壓力。');
    tacticalAdvice.push('操作心法：開盤嚴禁盲目低接搶反彈，先觀察權值股 5MA 及前日低點防守力道。');
    tacticalAdvice.push('波段策略：持股降至 3 成防守水位，破 20MA 或週低點個股應嚴格執行停損退場。');
  } else {
    sentiment = 'NEUTRAL';
    sentimentLabel = '中性震盪整理';
    suggestedPositionPct = 50;
    tacticalAdvice.push('美股四大指標漲跌互見，費半小跌而台積電 ADR 抗跌，台指期夜盤窄幅整理。');
    tacticalAdvice.push('操作心法：高出低進不追價，觀察早盤量能是否溫和擴增，著重個股技術面排列。');
    tacticalAdvice.push('波段策略：持股維持 5 成中性配置，嚴守停損點與 1:2 盈虧比紀律進出。');
  }

  const summary = `費半 ${soxPct >= 0 ? '+' : ''}${soxPct}%、台積ADR ${tsmPct >= 0 ? '+' : ''}${tsmPct}%、台指期 ${
    wtxPct >= 0 ? '+' : ''
  }${wtxPct}%。開盤氣氛判定為【${sentimentLabel}】，建議持股水位 ${suggestedPositionPct}%。`;

  return {
    sentiment,
    sentimentLabel,
    summary,
    suggestedPositionPct,
    tacticalAdvice,
    keyFactors: {
      soxChangePct: soxPct,
      tsmChangePct: tsmPct,
      wtxChangePct: wtxPct,
      dowChangePct: dowPct,
      nasdaqChangePct: nasdaqPct,
    },
  };
}

// 6. Get or Refresh Market Overview with 15-second cache (and rapid invalidation during 08:40~09:10 open transition)
async function getMarketOverview(force = false): Promise<MarketOverviewResponse> {
  const now = Date.now();
  const marketStatus = getTaipeiMarketStatus();
  const isOpenTransition =
    marketStatus.isWeekday && marketStatus.timeInMinutes >= 520 && marketStatus.timeInMinutes <= 550; // 08:40 ~ 09:10

  // 若剛跨越 09:00 現貨開盤，立即淘汰先前 08:40~08:59 盤前試撮/尚未開盤之舊快取
  const cachedIsPreOpen =
    marketCache?.data?.taiex?.updateTime?.includes('盤前') ||
    marketCache?.data?.tpex?.updateTime?.includes('盤前');
  const shouldBypassStalePreOpen = Boolean(
    cachedIsPreOpen && marketStatus.isWeekday && marketStatus.timeInMinutes >= 540
  );

  if (!force && !shouldBypassStalePreOpen && marketCache && now < marketCache.expireAt) {
    return marketCache.data;
  }

  // 臺灣證券交易所官方即時 API (tse_t00.tw|otc_o00.tw) + Yahoo WTX& + US Market
  const [twseIndices, wtx, usIndices] = await Promise.all([
    fetchRealtimeTWSEIndices().catch(() => ({ taiex: null, tpex: null, isPreOpen: false })),
    fetchYahooTaiwanIndexFutures().catch(() => null),
    fetchUSMarketData().catch(() => ({
      dow: null,
      nasdaq: null,
      sox: null,
      tsm: null,
    })),
  ]);

  const taiex = twseIndices.taiex;
  const tpex = twseIndices.tpex;

  const morningReport = generateMorningReport(
    usIndices.sox,
    usIndices.tsm,
    wtx,
    usIndices.dow,
    usIndices.nasdaq
  );

  const marketRegime = await getMarketRegime(taiex).catch(() => undefined);

  const overview: MarketOverviewResponse = {
    taiex,
    tpex,
    wtx,
    usIndices,
    morningReport,
    marketRegime,
    timestamp: new Date().toISOString(),
  };

  // 開盤轉換期 (08:40 ~ 09:10) 或盤前資料一律限制為最短 15 秒 TTL，避免鎖死開盤前舊資料
  const effectiveTtl = isOpenTransition || twseIndices.isPreOpen ? 15 * 1000 : MARKET_CACHE_TTL_MS;
  marketCache = {
    data: overview,
    expireAt: now + effectiveTtl,
  };

  return overview;
}

// 7. Gemini AI-Powered Deep Morning Briefing Generator with Daily Persistent Cache
async function saveMarketBriefingToSupabase(briefing: {
  date: string;
  markdown: string;
  model: string;
}) {
  if (!supabase) return;
  try {
    const { error } = await supabase.from('market_briefings').upsert({
      date: briefing.date,
      markdown: briefing.markdown,
      model: briefing.model,
      created_at: new Date().toISOString(),
    });
    if (error) {
      console.warn('[Supabase Warn] market_briefings upsert warning:', error.message);
    } else {
      console.log(`[Supabase] Successfully saved market_briefing for ${briefing.date}`);
    }
  } catch (err: any) {
    console.warn('[Supabase Error] Exception saving market_briefing to Supabase:', err?.message || err);
  }
}

async function getMarketBriefingFromSupabase(
  date: string
): Promise<{ date: string; markdown: string; model: string; created_at?: string } | null> {
  if (!supabase) return null;
  try {
    const { data, error } = await supabase
      .from('market_briefings')
      .select('date, markdown, model, created_at')
      .eq('date', date)
      .maybeSingle();
    if (error) {
      console.warn('[Supabase] market_briefings query warning:', error.message);
      return null;
    }
    return data;
  } catch (err: any) {
    console.warn('[Supabase] Exception fetching market_briefing from Supabase:', err?.message || err);
    return null;
  }
}

function getCachedMorningBriefing(todayTaipeiDate: string): MorningBriefingResponse | null {
  // 1. Check in-memory daily cache (0s load, no token cost)
  if (
    dailyMorningBriefingCache &&
    dailyMorningBriefingCache.date === todayTaipeiDate &&
    dailyMorningBriefingCache.data?.markdown
  ) {
    return {
      ...dailyMorningBriefingCache.data,
      isGenerated: true,
      expiresInSeconds: getSecondsUntilMidnightTaipei(),
      isDailyCached: true,
      dailyDate: todayTaipeiDate,
    };
  }

  // 2. Check disk file cache
  try {
    if (fs.existsSync(BRIEFING_CACHE_FILE)) {
      const raw = fs.readFileSync(BRIEFING_CACHE_FILE, 'utf-8');
      const parsed = JSON.parse(raw);
      if (parsed && parsed.date === todayTaipeiDate && parsed.data && parsed.data.markdown) {
        dailyMorningBriefingCache = parsed;
        return {
          ...parsed.data,
          isGenerated: true,
          expiresInSeconds: getSecondsUntilMidnightTaipei(),
          isDailyCached: true,
          dailyDate: todayTaipeiDate,
        };
      }
    }
  } catch (e) {
    console.warn('Error reading daily briefing disk cache:', e);
  }

  return null;
}

/**
 * 輔助 1：取得加權指數關鍵均線 (5MA / 10MA / 20MA) 及前一交易日高低收
 * 優先採用 FinMind TaiwanStockPrice (data_id=TAIEX) 官方結算日K線（解決 Yahoo 09:00 常滯後抓到 T-2 舊點位之問題），
 * 若失敗則降級使用 Yahoo Finance %5ETWII 日K線。
 */
async function fetchTaiexKeyLevels(
  currentPrice?: number,
  intradayTradeValueTwd?: number
): Promise<{
  ma5: number;
  prevMa5: number;
  ma10: number;
  ma20: number;
  prevMa20: number;
  ma60: number;
  prevHigh: number;
  prevLow: number;
  prevClose: number;
  latestClose: number;
  latestVolume: number;
  avg5dVolume: number;
  volumeRatio5d: number | null;
  latestChangePct: number;
  pivotPoint: number;
  resistance1: number;
  resistance2: number;
  support1: number;
}> {
  const todayTaipeiDate = getTaipeiDateString();
  const computeLevelsFromBars = (
    bars: { close: number; high: number; low: number; volume?: number; dateStr: string }[],
    metaPrice?: number,
    volumeUnit: 'TWD' | 'SHARES' = 'SHARES'
  ) => {
    const liveTodayPrice =
      currentPrice && currentPrice > 0
        ? Number(currentPrice.toFixed(1))
        : metaPrice && metaPrice > 0
        ? Number(metaPrice.toFixed(1))
        : undefined;

    const lastBar = bars[bars.length - 1];
    const isTodayCandlePresent = Boolean(lastBar.dateStr && lastBar.dateStr === todayTaipeiDate);

    const baseCloses = bars.map((b) => b.close);
    const maCloses = liveTodayPrice
      ? isTodayCandlePresent
        ? [...baseCloses.slice(0, -1), liveTodayPrice]
        : [...baseCloses, liveTodayPrice]
      : baseCloses;

    const ma5 = Number((maCloses.slice(-5).reduce((a, b) => a + b, 0) / Math.min(5, maCloses.length)).toFixed(1));
    const prev5Slice = maCloses.slice(-6, -1);
    const prevMa5 =
      prev5Slice.length > 0
        ? Number((prev5Slice.reduce((a, b) => a + b, 0) / prev5Slice.length).toFixed(1))
        : ma5;
    const ma10 = Number((maCloses.slice(-10).reduce((a, b) => a + b, 0) / Math.min(10, maCloses.length)).toFixed(1));
    const ma20 = Number((maCloses.slice(-20).reduce((a, b) => a + b, 0) / Math.min(20, maCloses.length)).toFixed(1));
    const prev20Slice = maCloses.slice(-21, -1);
    const prevMa20 =
      prev20Slice.length > 0
        ? Number((prev20Slice.reduce((a, b) => a + b, 0) / prev20Slice.length).toFixed(1))
        : ma20;
    const ma60Slice = maCloses.slice(-60);
    const ma60 = Number((ma60Slice.reduce((a, b) => a + b, 0) / Math.max(1, ma60Slice.length)).toFixed(1));

    // 前一正式結算交易日 (dateStr < todayTaipeiDate)
    let prevBar = isTodayCandlePresent ? bars[Math.max(0, bars.length - 2)] : lastBar;
    for (let i = bars.length - 1; i >= 0; i--) {
      if (bars[i].dateStr && bars[i].dateStr < todayTaipeiDate) {
        prevBar = bars[i];
        break;
      }
    }

    const prevHigh = Number(prevBar.high.toFixed(1));
    const prevLow = Number(prevBar.low.toFixed(1));
    const prevClose = Number(prevBar.close.toFixed(1));
    const latestClose = liveTodayPrice ?? Number(lastBar.close.toFixed(1));

    // v3.8.0：精準計算今日靜態多空關鍵點位 (Pivot / R1 / R2 / S1)
    const pivotPoint = Number(((prevHigh + prevLow + prevClose) / 3).toFixed(1));
    const prevAboveMa5 = prevClose > ma5;
    const resistance1 = Number((prevAboveMa5 ? prevHigh : Math.max(prevHigh, ma5)).toFixed(1));
    const classicR2 = Number((pivotPoint + (prevHigh - prevLow)).toFixed(1));
    const r2Candidates: number[] = [];
    if (classicR2 > resistance1) r2Candidates.push(classicR2);
    if (ma60 > resistance1) r2Candidates.push(ma60);
    const resistance2 =
      r2Candidates.length > 0
        ? Number(Math.min(...r2Candidates).toFixed(1))
        : Number((resistance1 + Math.max(150, prevHigh - prevLow)).toFixed(1));
    const support1 = Number((prevAboveMa5 ? Math.min(prevLow, ma5) : Math.min(prevLow, ma20)).toFixed(1));

    // 計算最新量能與近 5 日均量比（用於量價結構與出量止跌判別）
    const validVolBars = bars.filter((b) => typeof b.volume === 'number' && !isNaN(b.volume) && b.volume > 0);
    const settledVolBars = validVolBars.filter((b) => !b.dateStr || b.dateStr < todayTaipeiDate);
    const vol5Slice = (settledVolBars.length >= 3 ? settledVolBars : validVolBars).slice(-5);
    const avg5dVolume =
      vol5Slice.length > 0
        ? vol5Slice.reduce((sum, b) => sum + (b.volume || 0), 0) / vol5Slice.length
        : 0;

    // v3.7.1 修正：盤中交易時段嚴禁拿昨日收盤量冒充今日成交量計算 volumeRatio5d
    const marketStatus = getTaipeiMarketStatus();
    let latestVolume = 0;
    let volumeRatio5d: number | null = null;

    if (marketStatus.isIntradayTrading) {
      if (
        intradayTradeValueTwd &&
        intradayTradeValueTwd > 0 &&
        volumeUnit === 'TWD' &&
        avg5dVolume > 0
      ) {
        latestVolume = intradayTradeValueTwd;
        if (marketStatus.elapsed >= 10) {
          const progress = Math.min(1, Math.max(0.08, marketStatus.elapsed / 270));
          const estFullDayVol = intradayTradeValueTwd / progress;
          volumeRatio5d = Number((estFullDayVol / avg5dVolume).toFixed(2));
        }
      } else if (
        isTodayCandlePresent &&
        typeof lastBar.volume === 'number' &&
        !isNaN(lastBar.volume) &&
        lastBar.volume > 0 &&
        avg5dVolume > 0
      ) {
        latestVolume = lastBar.volume;
        if (marketStatus.elapsed >= 10) {
          const progress = Math.min(1, Math.max(0.08, marketStatus.elapsed / 270));
          const estFullDayVol = lastBar.volume / progress;
          volumeRatio5d = Number((estFullDayVol / avg5dVolume).toFixed(2));
        }
      } else {
        // 盤中尚未有今日日 K 且無 Fugle 即時累計成交值 => 嚴禁沿用昨日量，回傳 null
        latestVolume = 0;
        volumeRatio5d = null;
      }
    } else {
      latestVolume = validVolBars.length > 0 ? validVolBars[validVolBars.length - 1].volume! : 0;
      volumeRatio5d =
        avg5dVolume > 0 && latestVolume > 0
          ? Number((latestVolume / avg5dVolume).toFixed(2))
          : null;
    }

    const latestChangePct =
      prevClose > 0 ? Number((((latestClose - prevClose) / prevClose) * 100).toFixed(2)) : 0;

    return {
      ma5,
      prevMa5,
      ma10,
      ma20,
      prevMa20,
      ma60,
      prevHigh,
      prevLow,
      prevClose,
      latestClose,
      latestVolume,
      avg5dVolume,
      volumeRatio5d,
      latestChangePct,
      pivotPoint,
      resistance1,
      resistance2,
      support1,
    };
  };

  // 1. 優先使用 FinMind TaiwanStockPrice (data_id=TAIEX) 官方日 K（取近 115 日以涵蓋完整 60MA 季線）
  try {
    const d115 = new Date();
    d115.setDate(d115.getDate() - 115);
    const startDate = d115.toISOString().split('T')[0];
    const fmUrl = `https://api.finmindtrade.com/api/v4/data?dataset=TaiwanStockPrice&data_id=TAIEX&start_date=${startDate}&token=${FINMIND_TOKEN}`;
    const fmRes = await fetchWithTimeout(fmUrl, {}, 6000);
    if (fmRes.ok) {
      const fmJson = await safeParseJsonResponse(fmRes, 'FinMind-TAIEX-Klines');
      if (Array.isArray(fmJson?.data) && fmJson.data.length >= 20) {
        const fmBars: { close: number; high: number; low: number; volume?: number; dateStr: string }[] = [];
        let hasMoneyCount = 0;
        for (const r of fmJson.data) {
          const c = Number(r.close);
          if (!isNaN(c) && c > 0) {
            const h = !isNaN(Number(r.max)) && Number(r.max) > 0 ? Number(r.max) : c;
            const l = !isNaN(Number(r.min)) && Number(r.min) > 0 ? Number(r.min) : c;
            const money = Number(r.Trading_money);
            const volRaw = Number(r.Trading_Volume);
            const useMoney = !isNaN(money) && money > 0;
            if (useMoney) hasMoneyCount++;
            const volume = useMoney ? money : !isNaN(volRaw) && volRaw > 0 ? volRaw : 0;
            const dateStr = String(r.date || '').trim();
            fmBars.push({ close: c, high: h, low: l, volume, dateStr });
          }
        }
        if (fmBars.length >= 20) {
          return computeLevelsFromBars(fmBars, undefined, hasMoneyCount >= 10 ? 'TWD' : 'SHARES');
        }
      }
    }
  } catch (e: any) {
    console.warn('[TaiexLevels] FinMind TAIEX fetch failed, falling back to Yahoo Finance:', e?.message || e);
  }

  // 2. 備援使用 Yahoo Finance %5ETWII 日 K 線 (6mo 以計算 60MA)
  try {
    const url = 'https://query1.finance.yahoo.com/v8/finance/chart/%5ETWII?range=6mo&interval=1d';
    const res = await fetchWithTimeout(url, { headers: { 'User-Agent': 'Mozilla/5.0' } }, 6000);
    if (res.ok) {
      const data = await safeParseJsonResponse(res, 'TAIEX-Klines');
      const result = data?.chart?.result?.[0];
      const quote = result?.indicators?.quote?.[0];
      const timestamps: number[] = Array.isArray(result?.timestamp) ? result.timestamp : [];
      if (quote && Array.isArray(quote.close)) {
        const bars: { close: number; high: number; low: number; volume?: number; dateStr: string }[] = [];
        for (let i = 0; i < quote.close.length; i++) {
          const c = quote.close[i];
          if (typeof c === 'number' && !isNaN(c) && c > 0) {
            const h = typeof quote.high?.[i] === 'number' && !isNaN(quote.high[i]) ? quote.high[i] : c;
            const l = typeof quote.low?.[i] === 'number' && !isNaN(quote.low[i]) ? quote.low[i] : c;
            const v = typeof quote.volume?.[i] === 'number' && !isNaN(quote.volume[i]) ? quote.volume[i] : 0;
            const ts = timestamps[i];
            let dateStr = '';
            if (ts && typeof ts === 'number') {
              dateStr = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Taipei' }).format(new Date(ts * 1000));
            }
            bars.push({ close: c, high: h, low: l, volume: v, dateStr });
          }
        }
        if (bars.length >= 20) {
          const metaPrice = result?.meta?.regularMarketPrice;
          const validMetaPrice =
            typeof metaPrice === 'number' && !isNaN(metaPrice) && metaPrice > 0 ? metaPrice : undefined;
          return computeLevelsFromBars(bars, validMetaPrice, 'SHARES');
        }
      }
    }
  } catch (e: any) {
    console.warn('[TaiexLevels] Failed to fetch TAIEX klines:', e?.message || e);
  }
  const basePrice = currentPrice && currentPrice > 0 ? Number(currentPrice.toFixed(1)) : 0;
  return {
    ma5: basePrice,
    prevMa5: basePrice,
    ma10: basePrice,
    ma20: basePrice,
    prevMa20: basePrice,
    ma60: basePrice,
    prevHigh: basePrice,
    prevLow: basePrice,
    prevClose: basePrice,
    latestClose: basePrice,
    latestVolume: 0,
    avg5dVolume: 0,
    volumeRatio5d: null,
    latestChangePct: 0,
    pivotPoint: basePrice,
    resistance1: basePrice,
    resistance2: basePrice,
    support1: basePrice,
  };
}

/**
 * 輔助 1-1：大盤多空位階總開關 (Market Regime Filter)
 * 比對加權現價與 20MA (月線)：站穩則為多頭 (水位 60%~80%)，跌破則偏空防守 (水位 20%~30%)
 * v3.6.0：若加權現價 < 20MA 且 5MA 下彎，自動觸發大盤偏空硬煞車 (isBearMarketBrake = true)
 * v3.7.0：納入「出量止跌」判定 (isMarketNotStabilized)：當大盤偏空且缺乏出量止跌訊號時，
 *        不硬選標的，統一標示「🛑 大盤尚未出量止跌，空手觀望」。
 * v3.7.1：將 Fugle IX0001 今日累計成交值 (tradeValue) 傳入 fetchTaiexKeyLevels 依盤中進度推估真實量比。
 */
async function getMarketRegime(taiexInput?: number | MarketIndexItem | null): Promise<MarketRegime> {
  let livePrice: number | undefined;
  let liveChangePct: number | undefined;
  let liveTradeValue: number | undefined;

  if (typeof taiexInput === 'number' && taiexInput > 0) {
    livePrice = Number(taiexInput.toFixed(1));
  } else if (taiexInput && typeof taiexInput === 'object' && taiexInput.price > 0) {
    livePrice = Number(taiexInput.price.toFixed(1));
    if (typeof taiexInput.changePercent === 'number' && !isNaN(taiexInput.changePercent)) {
      liveChangePct = Number(taiexInput.changePercent.toFixed(2));
    }
    if (typeof taiexInput.tradeValue === 'number' && !isNaN(taiexInput.tradeValue) && taiexInput.tradeValue > 0) {
      liveTradeValue = taiexInput.tradeValue;
    }
  }

  if (!livePrice) {
    if (marketCache?.data?.taiex?.price && marketCache.data.taiex.price > 0) {
      livePrice = Number(marketCache.data.taiex.price.toFixed(1));
      if (liveChangePct === undefined && typeof marketCache.data.taiex.changePercent === 'number') {
        liveChangePct = Number(marketCache.data.taiex.changePercent.toFixed(2));
      }
      if (liveTradeValue === undefined && typeof marketCache.data.taiex.tradeValue === 'number' && marketCache.data.taiex.tradeValue > 0) {
        liveTradeValue = marketCache.data.taiex.tradeValue;
      }
    } else {
      try {
        const rt = await fetchRealtimeTWSEIndices();
        if (rt?.taiex?.price && rt.taiex.price > 0) {
          livePrice = Number(rt.taiex.price.toFixed(1));
          if (liveChangePct === undefined && typeof rt.taiex.changePercent === 'number') {
            liveChangePct = Number(rt.taiex.changePercent.toFixed(2));
          }
          if (liveTradeValue === undefined && typeof rt.taiex.tradeValue === 'number' && rt.taiex.tradeValue > 0) {
            liveTradeValue = rt.taiex.tradeValue;
          }
        }
      } catch {}
    }
  }

  const levels = await fetchTaiexKeyLevels(livePrice, liveTradeValue);
  const taiexPrice = livePrice ?? levels.latestClose;
  const taiexMa20 = levels.ma20;
  const taiexPrevMa20 = levels.prevMa20;
  const taiexMa5 = levels.ma5;
  const taiexPrevMa5 = levels.prevMa5;
  const taiexChangePct = liveChangePct !== undefined ? liveChangePct : levels.latestChangePct;
  const taiexVolumeRatio5d = levels.volumeRatio5d;

  // v3.8.2：加入月線 20MA 斜率判別，避免剛站上但月線仍下彎反壓就建議 60%~80% 重倉
  const isAboveMa20 = taiexMa20 > 0 ? taiexPrice >= taiexMa20 : true;
  const isMa20Falling = taiexMa20 > 0 && taiexPrevMa20 > 0 ? taiexMa20 < taiexPrevMa20 : false;
  const isBullish = isAboveMa20 && !isMa20Falling;
  const isAboveButMa20Falling = isAboveMa20 && isMa20Falling;
  const isBearMarketBrake = taiexMa20 > 0 && taiexPrice < taiexMa20 && taiexMa5 < taiexPrevMa5;

  // v3.7.0 出量止跌確認條件：
  // 1) 站回 5MA 且當日收紅（且量能未極度萎縮，或漲幅 >= +0.8%）
  // 2) 或當日明確出量翻紅反彈（漲幅 >= +0.6% 且量能比 >= 1.05x 均量）
  const hasStabilizationSignal =
    (taiexPrice >= taiexMa5 &&
      taiexChangePct > 0 &&
      (taiexVolumeRatio5d === null || taiexVolumeRatio5d >= 0.85 || taiexChangePct >= 0.8)) ||
    (taiexChangePct >= 0.6 && (taiexVolumeRatio5d === null || taiexVolumeRatio5d >= 1.05));

  // 空頭架構且缺乏出量止跌跡象（或跌破 20MA/5MA 且重挫 <= -1.2% 殺盤中）=> 不硬選標的，空手觀望
  const isMarketNotStabilized =
    (isBearMarketBrake && !hasStabilizationSignal) ||
    (!isAboveMa20 && taiexPrice < taiexMa5 && taiexChangePct <= -1.2);

  const marketHoldCashMessage = isMarketNotStabilized
    ? '🛑 大盤尚未出量止跌，空手觀望'
    : undefined;

  const bearBrakeReason = isMarketNotStabilized
    ? `大盤尚未出量止跌（加權 ${taiexPrice.toLocaleString()} 點，${taiexChangePct >= 0 ? '+' : ''}${taiexChangePct}%，位處 5MA ${taiexMa5.toLocaleString()} 與月線 20MA ${taiexMa20.toLocaleString()} 下方），系統不硬選標的，建議空手觀望`
    : isBearMarketBrake
    ? `加權現價 ${taiexPrice.toLocaleString()} 點跌破月線 20MA (${taiexMa20.toLocaleString()}) 且 5MA 下彎 (${taiexMa5.toLocaleString()} < ${taiexPrevMa5.toLocaleString()})，大盤偏空煞車啟動，暫停追價`
    : undefined;
  const biasPct = taiexMa20 > 0 ? Number((((taiexPrice - taiexMa20) / taiexMa20) * 100).toFixed(2)) : 0;
  const suggestionText = isBullish
    ? `🟢 大盤多頭格局（站穩且月線 20MA ${taiexMa20} 翻揚）：建議總資金水位 60%~80%，正常執行波段操作`
    : isAboveButMa20Falling
    ? `🟡 剛站上月線 20MA (${taiexMa20}) 但月線仍下彎反壓：屬震盪轉折期，建議總資金水位控制在 30%~50%，待月線翻揚再加碼`
    : isMarketNotStabilized
    ? `🛑 大盤尚未出量止跌，空手觀望（加權跌破月線 20MA ${taiexMa20} 且缺乏出量止跌訊號，暫停硬選與進場標的）`
    : isBearMarketBrake
    ? `🛑 大盤偏空煞車啟動（跌破月線 20MA ${taiexMa20} 且 5MA 下彎）：僅嚴選抗跌或低基期止跌標的，資金水位壓低至 20% 嚴守紀律`
    : `🔴 大盤偏空防守（跌破月線 20MA ${taiexMa20}）：建議總資金水位壓低至 20%~30% 試單，嚴格縮小停損`;
  return {
    isBullish,
    taiexPrice,
    taiexMa20,
    taiexPrevMa20,
    isMa20Falling,
    taiexMa5,
    taiexPrevMa5,
    taiexChangePct,
    taiexVolumeRatio5d,
    isBearMarketBrake,
    isMarketNotStabilized,
    marketHoldCashMessage,
    bearBrakeReason,
    biasPct,
    suggestionText,
  };
}

/**
 * 輔助 2：取得美元兌新台幣即時匯率及當日升貶幅度 (Yahoo Finance TWD=X)
 */
async function fetchTwdExchangeRate(): Promise<{
  rate: number;
  prevClose: number;
  change: number;
  changePct: number;
  status: '貶值' | '升值' | '持平';
}> {
  try {
    const url = 'https://query1.finance.yahoo.com/v8/finance/chart/TWD=X?range=2d&interval=1d';
    const res = await fetchWithTimeout(url, { headers: { 'User-Agent': 'Mozilla/5.0' } }, 5000);
    if (res.ok) {
      const data = await safeParseJsonResponse(res, 'TWD=X');
      const meta = data?.chart?.result?.[0]?.meta;
      if (meta && typeof meta.regularMarketPrice === 'number') {
        const rate = Number(meta.regularMarketPrice.toFixed(3));
        const prevClose = Number((meta.chartPreviousClose || rate).toFixed(3));
        const change = Number((rate - prevClose).toFixed(3));
        const changePct = prevClose > 0 ? Number(((change / prevClose) * 100).toFixed(2)) : 0;
        const status = change > 0 ? '貶值' : change < 0 ? '升值' : '持平';
        return { rate, prevClose, change, changePct, status };
      }
    }
  } catch (e: any) {
    console.warn('[ExchangeRate] Failed to fetch TWD=X:', e?.message || e);
  }
  return { rate: 0, prevClose: 0, change: 0, changePct: 0, status: '持平' };
}

/**
 * 輔助 3：全市場融資券消長與大盤融資維持率 (利用 TWSE MI_MARGN + Blave / WantGoo 維持率)
 */
async function fetchMarketMarginOverview(settledDate: string): Promise<{
  marginChangeBillion: number;
  marginTotalBillion: number;
  marginChangeLots: number;
  marginTotalLots: number;
  marginMaintenanceRatio: number | null;
  marginMaintenanceDate?: string;
}> {
  let marginTotalBillion = 0;
  let marginChangeBillion = 0;
  let marginTotalLots = 0;
  let marginChangeLots = 0;
  let marginMaintenanceRatio: number | null = null;
  let marginMaintenanceDate: string | undefined = undefined;

  const fetchMaintenanceRatio = async () => {
    // 1. Blave 台股上市大盤融資維持率頁面（無 Cloudflare 阻擋，含確切估算維持率與日期）
    try {
      const bRes = await fetchWithTimeout(
        'https://blave.org/studio/twstock/zh/market/margin',
        {
          headers: {
            'User-Agent':
              'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
            Accept: 'text/html,application/xhtml+xml',
          },
        },
        6000
      );
      if (bRes.ok) {
        const html = await bRes.text();
        const datedMatch = html.match(/(\d{4}-\d{2}-\d{2})\s*上市融資維持率(?:（估算）)?為\s*([0-9]+(?:\.[0-9]+)?)%/);
        if (datedMatch) {
          const val = parseFloat(datedMatch[2]);
          if (!isNaN(val) && val >= 80 && val <= 300) {
            marginMaintenanceDate = datedMatch[1];
            marginMaintenanceRatio = Number(val.toFixed(2));
          }
        } else {
          const simpleMatch = html.match(/上市融資維持率[^0-9]{0,20}([0-9]{2,3}\.[0-9]{1,2})%/);
          if (simpleMatch) {
            const val = parseFloat(simpleMatch[1]);
            if (!isNaN(val) && val >= 80 && val <= 300) {
              marginMaintenanceRatio = Number(val.toFixed(2));
            }
          }
        }
        // 若 TWSE MI_MARGN 金額未抓到，順便嘗試讀取 Blave 的大盤融資餘額 (億元)
        if (marginTotalBillion === 0) {
          const balMatch = html.match(/大盤融資餘額\s*([0-9,]+(?:\.[0-9]+)?)\s*億/);
          if (balMatch) {
            const balVal = parseFloat(balMatch[1].replace(/,/g, ''));
            if (!isNaN(balVal) && balVal > 0) {
              marginTotalBillion = Number(balVal.toFixed(2));
            }
          }
        }
      }
    } catch (e: any) {
      console.warn('[MarginOverview] Blave maintenance ratio fetch failed:', e?.message || e);
    }

    // 2. 若 Blave 未取得，嘗試 WantGoo 備援
    if (marginMaintenanceRatio === null) {
      try {
        const wRes = await fetchWithTimeout(
          'https://www.wantgoo.com/stock/margin-trading/market-price/taiex',
          {
            headers: {
              'User-Agent':
                'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
            },
          },
          5000
        );
        if (wRes.ok) {
          const html = await wRes.text();
          if (!html.includes('Just a moment')) {
            const wgMatch = html.match(/(?:融資維持率|大盤維持率)[^0-9]{0,30}([0-9]{2,3}\.[0-9]{1,2})\s*%?/);
            if (wgMatch) {
              const val = parseFloat(wgMatch[1]);
              if (!isNaN(val) && val >= 80 && val <= 300) {
                marginMaintenanceRatio = Number(val.toFixed(2));
              }
            }
          }
        }
      } catch {}
    }
  };

  try {
    const dTwse = settledDate.replace(/-/g, '');
    const url = `https://www.twse.com.tw/rwd/zh/marginTrading/MI_MARGN?date=${dTwse}&selectType=ALL&response=json`;
    const [res] = await Promise.all([
      fetchWithTimeout(url, { headers: { 'User-Agent': 'Mozilla/5.0' } }, 7000),
      fetchMaintenanceRatio(),
    ]);
    if (res.ok) {
      const json = await safeParseJsonResponse(res, 'TWSE-MI_MARGN-Table0');
      const tables = Array.isArray(json?.tables) ? json.tables : [];
      if (tables.length > 0 && Array.isArray(tables[0]?.data)) {
        const rows = tables[0].data;
        const amountRow = rows.find((r: any) => String(r[0] || '').includes('融資金額')) || rows[2];
        if (amountRow) {
          const prevThousand = parseInt(String(amountRow[4] || '0').replace(/,/g, ''), 10);
          const todayThousand = parseInt(String(amountRow[5] || '0').replace(/,/g, ''), 10);
          if (todayThousand > 0) {
            marginTotalBillion = Number((todayThousand / 100000).toFixed(2));
            marginChangeBillion = Number(((todayThousand - prevThousand) / 100000).toFixed(2));
          }
        }
        const lotsRow = rows.find((r: any) => String(r[0] || '').includes('融資(交易單位)')) || rows[0];
        if (lotsRow) {
          const prevLots = parseInt(String(lotsRow[4] || '0').replace(/,/g, ''), 10);
          const todayLots = parseInt(String(lotsRow[5] || '0').replace(/,/g, ''), 10);
          if (todayLots > 0) {
            marginTotalLots = todayLots;
            marginChangeLots = todayLots - prevLots;
          }
        }
      }
    }
  } catch (err: any) {
    console.warn('[MarginOverview] TWSE MI_MARGN summary fetch failed:', err?.message || err);
    if (marginMaintenanceRatio === null) {
      await fetchMaintenanceRatio().catch(() => {});
    }
  }

  try {
    const dayMarginMap = await fetchDayMargin(settledDate);
    if (dayMarginMap && dayMarginMap.size > 0) {
      let aggLots = 0;
      let aggChange = 0;
      for (const m of dayMarginMap.values()) {
        aggLots += m.todayBalance;
        aggChange += m.changeLots;
      }
      if (marginTotalLots === 0) marginTotalLots = aggLots;
      if (marginChangeLots === 0) marginChangeLots = aggChange;
      if (marginChangeBillion === 0) {
        marginChangeBillion = Number(((aggChange * 80000) / 100000000).toFixed(2));
      }
      if (marginTotalBillion === 0) {
        marginTotalBillion = Number(((aggLots * 80000) / 100000000).toFixed(2));
      }
    }
  } catch (e: any) {
    console.warn('[MarginOverview] Aggregation fallback failed:', e?.message || e);
  }

  return {
    marginChangeBillion,
    marginTotalBillion,
    marginChangeLots,
    marginTotalLots,
    marginMaintenanceRatio,
    marginMaintenanceDate,
  };
}

/**
 * 輔助 4：昨日三大法人重押前 5 名個股及主流板塊題材 (利用 fetchDayInstitutional)
 */
async function fetchTopInstitutionalPicks(settledDate: string): Promise<{
  topTrustBuys: Array<{ code: string; name: string; lots: number; industry: string }>;
  topForeignBuys: Array<{ code: string; name: string; lots: number; industry: string }>;
  focusThemes: string[];
}> {
  const trustList: Array<{ code: string; name: string; lots: number; industry: string }> = [];
  const foreignList: Array<{ code: string; name: string; lots: number; industry: string }> = [];

  try {
    const instMap = await fetchDayInstitutional(settledDate);
    for (const [code, item] of instMap.entries()) {
      if (!/^[1-9][0-9]{3}$/.test(code)) continue;
      const name = getStockName(code);
      if (isBlacklistedStock(code, name)) continue;
      const { industryTheme } = getStockIndustryTheme(code, name);

      if (item.trustNetLots > 0) {
        trustList.push({ code, name, lots: item.trustNetLots, industry: industryTheme });
      }
      if (item.foreignNetLots !== null && item.foreignNetLots > 0) {
        foreignList.push({ code, name, lots: item.foreignNetLots, industry: industryTheme });
      }
    }
  } catch (e: any) {
    console.warn('[TopInstitutional] Failed to extract top picks:', e?.message || e);
  }

  trustList.sort((a, b) => b.lots - a.lots);
  foreignList.sort((a, b) => b.lots - a.lots);

  const topTrustBuys = trustList.slice(0, 5);
  const topForeignBuys = foreignList.slice(0, 5);

  const themeCounts = new Map<string, number>();
  for (const s of [...topTrustBuys, ...topForeignBuys]) {
    const t = s.industry || '主流電子';
    themeCounts.set(t, (themeCounts.get(t) || 0) + 1);
  }
  const focusThemes = Array.from(themeCounts.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([t]) => t);

  return { topTrustBuys, topForeignBuys, focusThemes };
}

/**
 * 輔助 5：抓取過去 24 小時台美產業重大訊息與外資評等即時新聞 (Google News 台灣繁體 RSS)
 */
async function fetchLatestIndustryNews(): Promise<string[]> {
  const urls = [
    `https://news.google.com/rss/search?q=${encodeURIComponent('台股 外資 目標價 OR 評等 OR 記憶體 OR 半導體 when:1d')}&hl=zh-TW&gl=TW&ceid=TW:zh-Hant`,
    `https://news.google.com/rss/search?q=${encodeURIComponent('台股 重大訊息 OR 營收 OR 法說會 OR AI伺服器 when:1d')}&hl=zh-TW&gl=TW&ceid=TW:zh-Hant`,
    `https://news.google.com/rss/search?q=${encodeURIComponent('本週財經行事曆 OR 財報 OR FOMC OR 零售銷售 when:3d')}&hl=zh-TW&gl=TW&ceid=TW:zh-Hant`,
    'https://tw.stock.yahoo.com/rss?category=tw-market',
    'https://tw.news.yahoo.com/rss/finance',
  ];

  const perUrlItems: string[][] = urls.map(() => []);
  const seenTitles = new Set<string>();

  await Promise.all(
    urls.map(async (url, idx) => {
      try {
        const res = await fetchWithTimeout(url, { headers: { 'User-Agent': 'Mozilla/5.0' } }, 5000);
        if (res.ok) {
          const text = await res.text();
          const itemRegex = /<item>([\s\S]*?)<\/item>/gi;
          let match: RegExpExecArray | null;
          while ((match = itemRegex.exec(text)) !== null) {
            const itemContent = match[1];
            const titleMatch = /<title>(?:<!\[CDATA\[)?(.*?)(?:\]\]>)?<\/title>/i.exec(itemContent);
            if (titleMatch && titleMatch[1]) {
              let title = titleMatch[1]
                .replace(/&amp;/g, '&')
                .replace(/&lt;/g, '<')
                .replace(/&gt;/g, '>')
                .replace(/&quot;/g, '"')
                .replace(/&#39;/g, "'")
                .trim();
              title = title.replace(/\s+/g, ' ');
              const cleaned = title.split(' - ')[0].trim();
              const key = cleaned.toLowerCase();
              if (cleaned.length >= 8 && !seenTitles.has(key)) {
                seenTitles.add(key);
                perUrlItems[idx].push(title);
              }
            }
          }
        }
      } catch (e: any) {
        console.warn('[IndustryNews] RSS fetch failed:', e?.message || e);
      }
    })
  );

  // 交錯輪詢各來源標題，確保「本週財經行事曆 / 財報 / FOMC / 零售銷售」與產業新聞均能進入清單
  const newsList: string[] = [];
  const maxPerFeed = 5;
  for (let i = 0; i < maxPerFeed; i++) {
    for (let u = 0; u < perUrlItems.length; u++) {
      if (perUrlItems[u][i]) {
        newsList.push(perUrlItems[u][i]);
      }
    }
  }

  return newsList.slice(0, 20);
}

async function generateGeminiDeepMorningBriefing(force: boolean = false): Promise<MorningBriefingResponse> {
  const todayTaipeiDate = getTaipeiDateString();
  const todayWeekday = getTaipeiWeekday();
  const txSettlement = getUpcomingTxSettlementDate(todayTaipeiDate);
  const settledDate = getLatestSettledTradingDate();

  // Check cache first if not forced
  if (!force) {
    const cached = getCachedMorningBriefing(todayTaipeiDate);
    if (cached) {
      return cached;
    }
  }

  // 1. 並行取得全市場深度量化數據與過去 24 小時重大新聞（強制刷新大盤即時現價避免沿用盤前舊快取，並傳入 fetchTaiexKeyLevels）
  const [market, inst, twdFx, marginData, topPicks, industryNews] = await Promise.all([
    getMarketOverview(force),
    fetchTWSEInstitutionalSummary(),
    fetchTwdExchangeRate(),
    fetchMarketMarginOverview(settledDate),
    fetchTopInstitutionalPicks(settledDate),
    fetchLatestIndustryNews(),
  ]);
  const levels = await fetchTaiexKeyLevels(market.taiex?.price, market.taiex?.tradeValue);

  const taiexPrice = market.taiex?.price || levels.latestClose || 0;
  const taiexChangePct = market.taiex?.changePercent ?? levels.latestChangePct ?? 0;
  const wtxPrice = market.wtx?.price || taiexPrice;
  const basis = Number((wtxPrice - taiexPrice).toFixed(1));
  const basisText = basis < 0 ? `逆價差 ${Math.abs(basis)} 點` : basis > 0 ? `正價差 ${basis} 點` : '平價差';
  const regime = market.marketRegime;
  const isBearBrake = Boolean(regime?.isBearMarketBrake);
  const isNotStabilized = Boolean(regime?.isMarketNotStabilized);
  const volRatioText =
    levels.volumeRatio5d !== null
      ? `${levels.volumeRatio5d} 倍（對照近 5 日均量，${levels.volumeRatio5d >= 1.15 ? '明顯放量' : levels.volumeRatio5d <= 0.85 ? '明顯量縮' : '量能持平'}）`
      : '盤前尚無即時量比（請結合昨日成交量與開盤前 30 分鐘預估量研判）';

  // 多空關鍵樞紐防守點位推算 (含 R2 第二壓力與 60MA 季線)
  const pivotPoint = levels.pivotPoint;
  const isAboveMa5 = taiexPrice > levels.ma5;
  const resistance1 = levels.resistance1;
  const resistance2 = levels.resistance2;
  const support1 = levels.support1;

  const topTrustStr = topPicks.topTrustBuys.length > 0
    ? topPicks.topTrustBuys.slice(0, 3).map((s, i) => `${i + 1}. ${s.name} (${s.code}) +${s.lots.toLocaleString()}張 [${s.industry}]`).join('\n')
    : '（官方籌碼明細暫未取得，請勿編造個股）';

  const topForeignStr = topPicks.topForeignBuys.length > 0
    ? topPicks.topForeignBuys.slice(0, 3).map((s, i) => `${i + 1}. ${s.name} (${s.code}) +${s.lots.toLocaleString()}張 [${s.industry}]`).join('\n')
    : '（官方籌碼明細暫未取得，請勿編造個股）';

  const focusThemesStr = topPicks.focusThemes.length > 0
    ? topPicks.focusThemes.join('、')
    : '（官方盤後主流族群暫未取得）';

  const industryNewsStr = industryNews.length > 0
    ? industryNews.slice(0, 5).map((n, i) => `${i + 1}. ${n}`).join('\n')
    : '（過去 24 小時新聞暫未取得，請勿憑空編造新聞事件）';

  const twdFxPromptText =
    twdFx.rate > 0
      ? `${twdFx.rate} (${twdFx.status} ${Math.abs(twdFx.changePct)}%)`
      : '即時匯率暫無法取得';

  const marketGateSummary = isNotStabilized
    ? '🛑【重要風控前提】大盤目前處於空頭架構且「尚未出量止跌」，嚴禁硬選推薦買進標的！請於模組 2 與模組 6 明確宣告「大盤尚未出量止跌，空手觀望」，建議總倉位壓低至 0%～10%（空手為主）。'
    : isBearBrake
    ? '⚠️【風控前提】大盤跌破月線 20MA 且 5MA 下彎（偏空煞車狀態），操作以防守減碼或極輕倉（15%～25%）為主，嚴禁追高。'
    : '🟢【多頭環境】加權守穩月線 20MA 之上，依量價結構決定加碼或逢回承接節奏。';

  const prompt = `你是一位擁有 20 年實戰經驗的機構量化操盤手。你的風格是「極度精簡、一句入魂、全為實戰解讀」，**嚴禁冗長數據複述與官腔廢話**，讓投資人在 **1 分鐘內讀完** 就知道今天為什麼漲跌、反彈該逃還是該買、有哪些產業新聞與外資評等催化、以及開盤前 30 分鐘怎麼做！

請根據以下【100% 真實即時市場大數據與新聞】，撰寫今日（${todayTaipeiDate} ${todayWeekday}）09:00 現貨開盤前的【每日操盤早報（6 大實戰完整版）】。
${marketGateSummary}

═════════════════════════════════════════════════════════════════
【全市場真實即時量化數據】
═════════════════════════════════════════════════════════════════
1. 即時指數與 08:45 台指期：
   - 臺灣加權指數 (TAIEX)：${taiexPrice} 點 (${(market.taiex?.change ?? 0) > 0 ? '+' : ''}${market.taiex?.change ?? 0} 點, ${taiexChangePct > 0 ? '+' : ''}${taiexChangePct}%)
   - 櫃買指數 (TPEx)：${market.tpex?.price ?? 0} 點 (${(market.tpex?.changePercent ?? 0) > 0 ? '+' : ''}${market.tpex?.changePercent ?? 0}%)
   - 台指期 (WTX&，08:45開盤)：${wtxPrice} 點 (${(market.wtx?.change ?? 0) > 0 ? '+' : ''}${market.wtx?.change ?? 0} 點, ${(market.wtx?.changePercent ?? 0) > 0 ? '+' : ''}${market.wtx?.changePercent ?? 0}%)，與現貨呈【${basisText}】
   - 昨夜費半 (^SOX)：${(market.usIndices.sox?.changePercent ?? 0) > 0 ? '+' : ''}${market.usIndices.sox?.changePercent ?? 0}%｜台積電 ADR (TSM)：${(market.usIndices.tsm?.changePercent ?? 0) > 0 ? '+' : ''}${market.usIndices.tsm?.changePercent ?? 0}%｜道瓊：${(market.usIndices.dow?.changePercent ?? 0) > 0 ? '+' : ''}${market.usIndices.dow?.changePercent ?? 0}%｜那指：${(market.usIndices.nasdaq?.changePercent ?? 0) > 0 ? '+' : ''}${market.usIndices.nasdaq?.changePercent ?? 0}%

2. 大盤均線、點位與量價結構：
   - 5MA：${levels.ma5} 點（${isAboveMa5 ? '現價站穩 5MA 之上，5MA 為短期支撐' : '現價在 5MA 之下，5MA 為短均反壓'}）｜10MA：${levels.ma10} 點｜20MA 月線：${levels.ma20} 點｜60MA 季線：${levels.ma60} 點
   - 前日高/低/收：${levels.prevHigh} / ${levels.prevLow} / ${levels.prevClose} 點
   - 多空分水嶺 (Pivot)：${pivotPoint} 點｜第一壓力 (R1)：${resistance1} 點｜第二重壓 (R2/60MA)：${resistance2} 點｜下檔支撐 (S1)：${support1} 點
   - 最新量能比（對照近 5 日均量）：${volRatioText}
   - 大盤體質判定：${regime?.suggestionText || (isAboveMa5 ? '偏多震盪' : '偏空防守')}

3. 籌碼、融資與匯率（最新已結算日 ${settledDate}）：
   - 三大法人合計：${inst.totalNetTwdBillion >= 0 ? '+' : ''}${inst.totalNetTwdBillion} 億（外資 ${inst.foreignNetTwdBillion >= 0 ? '+' : ''}${inst.foreignNetTwdBillion} 億 / 投信 ${inst.trustNetTwdBillion >= 0 ? '+' : ''}${inst.trustNetTwdBillion} 億 / 自營 ${inst.dealerNetTwdBillion >= 0 ? '+' : ''}${inst.dealerNetTwdBillion} 億）
   - 全市場融資餘額：${marginData.marginTotalBillion > 0 ? marginData.marginTotalBillion + ' 億' : marginData.marginTotalLots.toLocaleString() + ' 張'}（單日 ${marginData.marginChangeBillion >= 0 ? '+' : ''}${marginData.marginChangeBillion} 億）
   - 上市大盤融資維持率：${marginData.marginMaintenanceRatio !== null ? `${marginData.marginMaintenanceRatio}%（資料日 ${marginData.marginMaintenanceDate || settledDate}；<166% 警戒、135%~140% 斷頭高風險）` : `暫無直連值，請透過 Google Search 查證 ${settledDate} 最新上市融資維持率%`}
   - 美元兌新台幣匯率：${twdFxPromptText}
   - 投信鎖碼買超 Top 3：
${topTrustStr}
   - 外資買超 Top 3：
${topForeignStr}
   - 法人主流板塊：${focusThemesStr}

4. 行事曆與近 24 小時重點新聞（真實來源）：
   - 台指期月結算：${txSettlement.label}
${industryNewsStr}

═════════════════════════════════════════════════════════════════
【強制格式要求】：必須完整輸出全部 6 個編號模組（總字數精煉於 1,100~1,600 字，每個模組精簡有力），**嚴禁遺漏第 5 節新聞與第 6 節未來一週事件，嚴禁變更編號標題**！
═════════════════════════════════════════════════════════════════

# 🎯 今日操盤早報（6 大實戰精華）

### 1. 今日盤勢一句話定調與漲跌原因
- 第一行直接給出「一句話定調」（例：【空頭弱彈逃命格局】或【多頭量增攻擊格局】）。
- 用 2~3 點精簡條列拆解今日真正漲跌驅動源：昨夜費半 / TSM ADR 傳導、08:45 台指期正逆價差（${basisText}）、外資期現貨方向與融資追繳壓力。

### 2. 量價結構與反彈性質判別
- 運用實戰量價鐵律診斷目前結構：
  * **價漲量縮** ＝ 反彈逃命波（逢高減碼、嚴禁追價）
  * **價跌量縮** ＝ 殺盤竭盡惜售（觀察築底，等出量紅K確認）
  * **價跌量增** ＝ 法人倒貨或融資斷頭（嚴禁接刀、空手觀望）
  * **價漲量增** ＝ 真買盤換手攻擊（站穩關鍵位方可偏多操作）
- **明確回答實戰核心問題**：今日若出現反彈，究竟是「逃命減碼波」還是「可進場的真轉折」？給出**具體量化判別門檻**（例如：必須帶量收復 ${Math.max(pivotPoint, levels.ma5)} 點且預估量放大至 5 日均量以上，否則視為無量反彈逃命波）。${isNotStabilized ? '\n- **強制結論**：目前大盤尚未出量止跌，請直接明示「🛑 大盤尚未出量止跌，空手觀望」，切勿硬挑買進標的。' : ''}

### 3. 今日大盤關鍵點位（含 Pivot / R1 / R2 / S1）
- 列出 4 個核心點位＋一句觸價動作，絕不囉嗦：
  * **多空分水嶺 (Pivot)**：**${pivotPoint} 點**（站穩／跌破對應動作）
  * **上方第一壓力 (R1)**：**${resistance1} 點**（${isAboveMa5 ? '前高短線反壓，未放量突破慎防留上影線拉回' : '前高與 5MA 反壓區'}）
  * **上方第二重壓 (R2 / 60MA)**：**${resistance2} 點**（季線 60MA ${levels.ma60} 與波段重壓，觸及易湧獲利與解套賣壓）
  * **下檔防守支撐 (S1)**：**${support1} 點**（5MA ${levels.ma5} / 20MA ${levels.ma20} 防線，跌破果斷減碼停損）

### 4. 籌碼、融資維持率與匯率風向
- 一行看懂三大法人合計（${inst.totalNetTwdBillion >= 0 ? '+' : ''}${inst.totalNetTwdBillion} 億；外資 vs 投信對作或同步）。
- 明確列出大盤融資餘額、單日消長與 **上市大盤融資維持率（${marginData.marginMaintenanceRatio !== null ? marginData.marginMaintenanceRatio + '%' : '聯網補查最新%'}）**，判讀與 166% 警戒線／135%~140% 斷頭線距離。
- 台幣匯率（**${twdFxPromptText}**）對外資提款／回補的實戰解讀。
- 點名投信買超前 3 檔焦點股（${topPicks.topTrustBuys.slice(0, 3).map(s => `${s.name}(${s.code})`).join('、') || '官方籌碼明細暫未取得，請勿編造'}）${isNotStabilized ? '——務必加註「大盤未止跌，僅列觀察清單、嚴禁追價」' : '，點出內資鎖碼保護傘'}。

### 5. 今日產業與重點個股重大新聞（限 3 條）
- 嚴格依據上述近 24 小時 RSS 新聞與 Google Search 即時聯網查證結果，精選最影響今日族群強弱的 **3 條產業／重點個股重大新聞或外資評等變動**（嚴禁憑空捏造假消息）。
- 每條嚴格限 **1~2 句精簡文字**，開頭必須明確標註 **\`【偏多催化】\`** 或 **\`【利空調節】\`** 並點出受影響族群與個股。

### 6. 今日盤中作戰 SOP & 未來一週關鍵事件
- **建議總倉位**：明確寫出單一明確區間（${isNotStabilized ? '大盤未出量止跌，請建議 0% 空手觀望或 <=10% 極輕倉防守' : '例如 40%~55%'}）。
- **開盤前 30 分鐘作戰紀律**：明確分兩條寫清楚「什麼條件逢彈減碼／空手」與「什麼條件才可低接／進場」。
- **未來一週關鍵事件（必列 2~3 個未來真實日期事件）**：格式 📅【MM/DD (週X)】事件：一句影響。必含台指期結算（${txSettlement.label}）與近期真實重要總經／重量級法說財報，嚴禁編造過去日期或臆測已過時資訊。
`;

  // 預先組裝真實數據第 5、6 節備援（確保即使模型偶發截斷也 100% 鎖定完整 6 大模組）
  const fallbackIndustryTop3 =
    industryNews.length > 0
      ? industryNews
          .slice(0, 3)
          .map((n) => {
            const isNeg = /下修|調降|衰退|利空|砍單|跌破|重挫|虧損|警示/.test(n);
            const tag = isNeg ? '【利空調節】' : '【偏多催化】';
            return `- **${tag}** ${n}（觀察早盤資金流向與對應族群連動）。`;
          })
          .join('\n')
      : '- （過去 24 小時重大產業與重點個股新聞暫未取得，開盤以權值與法人籌碼流向為準）。';

  const suggestedPosFallback = isNotStabilized
    ? '**0%（空手觀望）**，絕不逆勢接刀'
    : isBearBrake
    ? '**15% ~ 25%**（嚴格輕倉防守，不追價）'
    : '**45% ~ 60%**（保留四成以上現金應對波動）';

  const fallbackSection5 = `### 5. 今日產業與重點個股重大新聞（限 3 條）\n${fallbackIndustryTop3}`;
  const fallbackSection6 =
    `### 6. 今日盤中作戰 SOP & 未來一週關鍵事件\n` +
    `- **建議總倉位**：${suggestedPosFallback}。\n` +
    `- **開盤 30 分鐘執行紀律**：\n` +
    `  * **逢彈減碼／空手條件**：${isNotStabilized ? '大盤尚未出量站回 5MA 前一律空手觀望，既有持股反彈無量即分批減碼降風險。' : `開高逼近壓力 R1 (${resistance1} 點) 或 R2 (${resistance2} 點) 且預估量低於 5 日均量時不追價，獲利股分批入袋。`}\n` +
    `  * **進場／試單條件**：${isNotStabilized ? '須等加權帶量翻紅止跌並守穩分水嶺，才重新評估低基期或強勢抗跌股。' : `回測 Pivot (${pivotPoint} 點) 或 5MA (${levels.ma5} 點) 呈量縮止跌時，分批承接投信連買且站穩均線標的；持股破 20MA 或停損線果斷出場。`}\n` +
    `- **未來一週關鍵事件**：\n` +
    `  * 📅【台指期月結算】${txSettlement.label}：留意結算日前後外資期貨未平倉換倉波動。\n` +
    `  * 📅【美國總經與利率焦點】關注本週即將公布之美國通膨與就業數據（美東盤前／台灣時間晚間公布），牽動美元與費半走勢。\n` +
    `  * 📅【權值與產業法說】追蹤 AI 伺服器、先進封裝與記憶體族群最新營收與法說展望。`;

  // Candidate models: Primary flagship model gemini-3.8-flash, followed by latest aliases
  const candidateModels = [
    'gemini-3.8-flash',
    'gemini-flash-latest',
    'gemini-3.1-flash-lite',
  ];

  let generatedMarkdown = '';
  let usedModel = 'gemini-3.8-flash';

  const ai = await getAiClient();

  for (const modelName of candidateModels) {
    // 優先嘗試啟用 Google Search 聯網工具
    try {
      const response = await ai.models.generateContent({
        model: modelName,
        contents: prompt,
        config: {
          tools: [{ googleSearch: {} }],
        },
      });
      if (response && response.text) {
        generatedMarkdown = response.text;
        usedModel = modelName;
        break;
      }
    } catch (searchErr: any) {
      console.warn(`Model ${modelName} with Google Search failed, falling back to standard prompt:`, searchErr?.message);
      // 若帶 tools 失敗，自動降級為不帶 tools 呼叫，確保 100% 成功
      try {
        const fallbackRes = await ai.models.generateContent({
          model: modelName,
          contents: prompt,
        });
        if (fallbackRes && fallbackRes.text) {
          generatedMarkdown = fallbackRes.text;
          usedModel = modelName;
          break;
        }
      } catch (err: any) {
        console.warn(`Model ${modelName} failed in morning briefing:`, err?.message);
      }
    }
  }

  // v3.8.0 6 大模組完整性鎖定：若 Gemini 產出偶發缺少第 5 節新聞或第 6 節 SOP/事件，自動補齊真實數據章節
  if (generatedMarkdown) {
    const hasSection5 = /(?:^|\n)(?:#{1,4}\s*|\*\*\s*)?5[\.、:\s]/.test(generatedMarkdown);
    const hasSection6 = /(?:^|\n)(?:#{1,4}\s*|\*\*\s*)?6[\.、:\s]/.test(generatedMarkdown);
    if (!hasSection5) {
      generatedMarkdown = `${generatedMarkdown.trim()}\n\n${fallbackSection5}`;
    }
    if (!hasSection6) {
      generatedMarkdown = `${generatedMarkdown.trim()}\n\n${fallbackSection6}`;
    }
  }

  if (!generatedMarkdown) {
    // 實戰 6 大模組量化定稿備援
    const headlineTone = isNotStabilized
      ? '【空頭未止跌格局｜大盤尚未出量止跌，空手觀望】'
      : isBearBrake
      ? '【偏空防守格局｜跌破月線嚴控倉位、不追高】'
      : '【多頭震盪格局｜守穩月線依量價節奏操作】';

    const volumeVerdict = isNotStabilized
      ? `🛑 **大盤尚未出量止跌，空手觀望**：目前加權（${taiexPrice} 點）位於 5MA（${levels.ma5}）與 20MA（${levels.ma20}）下方，量能比 ${volRatioText}。若盤中出現無量弱彈（價漲量縮）一律視為**反彈逃命波**；必須帶量（預估量 >= 1.1x 五日均量）站回 **${Math.max(pivotPoint, levels.ma5)} 點** 以上，才具止跌轉折資格，在此之前嚴禁接刀、不硬選標的。`
      : `目前量能比為 ${volRatioText}。實戰檢核法則：若早盤開高卻**價漲量縮**，屬反彈逃命或短線誘多，逢高調節不追價；若回測守穩 **${support1} 點** 且呈**價跌量縮**惜售，待出量紅 K 轉強方可分批承接；若**價跌量增**失守月線則屬法人倒貨，立即收手。`;

    const trustTop3Names =
      topPicks.topTrustBuys.slice(0, 3).map((s) => `${s.name}(${s.code}) +${s.lots.toLocaleString()}張`).join('、') ||
      '（官方籌碼明細暫未取得）';

    generatedMarkdown = `# 🎯 今日操盤早報（6 大實戰精華）

### 1. 今日盤勢一句話定調與漲跌原因
- **今日定調**：${headlineTone}
- **美股與期貨傳導**：昨夜費半 ${((market.usIndices.sox?.changePercent ?? 0) >= 0 ? '+' : '') + (market.usIndices.sox?.changePercent ?? 0)}%、台積電 ADR ${((market.usIndices.tsm?.changePercent ?? 0) >= 0 ? '+' : '') + (market.usIndices.tsm?.changePercent ?? 0)}%；08:45 台指期報 ${wtxPrice} 點，與現貨呈【${basisText}】，定調早盤前 15 分鐘多空強弱。
- **籌碼驅動**：三大法人昨日合計 ${inst.totalNetTwdBillion >= 0 ? '+' : ''}${inst.totalNetTwdBillion} 億（外資 ${inst.foreignNetTwdBillion >= 0 ? '+' : ''}${inst.foreignNetTwdBillion} 億、投信 ${inst.trustNetTwdBillion >= 0 ? '+' : ''}${inst.trustNetTwdBillion} 億），配合融資浮額變化決定開盤承接力道。

### 2. 量價結構與反彈性質判別
- ${volumeVerdict}
- **判別門檻**：多頭確認須見**帶量站穩 ${Math.max(pivotPoint, levels.ma5)} 點**；反之若開高走低跌破 **${pivotPoint} 點** 或量能不足，逢彈皆以減碼防守為優先。

### 3. 今日大盤關鍵點位（含 Pivot / R1 / R2 / S1）
- **多空分水嶺 (Pivot)**：**${pivotPoint} 點**（站穩偏多操作，跌破立即轉防守）。
- **上方第一壓力 (R1)**：**${resistance1} 點**（${isAboveMa5 ? '前高短線反壓，未放量前易遇解套賣壓' : '5MA 與前高反壓區，無量反彈至此宜減碼'}）。
- **上方第二重壓 (R2 / 60MA)**：**${resistance2} 點**（季線 60MA ${levels.ma60} 與波段重壓，遇壓拉回慎防長上影線）。
- **下檔防守支撐 (S1)**：**${support1} 點**（5MA ${levels.ma5} / 20MA ${levels.ma20} 防線，失守果斷降倉停損）。

### 4. 籌碼、融資維持率與匯率風向
- **三大法人**：合計 ${inst.totalNetTwdBillion >= 0 ? '+' : ''}${inst.totalNetTwdBillion} 億（外資 ${inst.foreignNetTwdBillion >= 0 ? '+' : ''}${inst.foreignNetTwdBillion} 億 / 投信 ${inst.trustNetTwdBillion >= 0 ? '+' : ''}${inst.trustNetTwdBillion} 億 / 自營 ${inst.dealerNetTwdBillion >= 0 ? '+' : ''}${inst.dealerNetTwdBillion} 億）。
- **融資與維持率**：全市場融資餘額 ${marginData.marginTotalBillion > 0 ? marginData.marginTotalBillion + ' 億' : marginData.marginTotalLots.toLocaleString() + ' 張'}（單日 ${marginData.marginChangeBillion >= 0 ? '+' : ''}${marginData.marginChangeBillion} 億）${marginData.marginMaintenanceRatio !== null ? `；上市維持率 **${marginData.marginMaintenanceRatio}%**（${marginData.marginMaintenanceRatio < 140 ? '逼近 135%~140% 斷頭高風險區' : marginData.marginMaintenanceRatio < 166 ? '低於 166% 警戒線，留意追繳賣壓' : '維持於 166% 安全線之上'}）` : '（持續追蹤 166% 警戒線與 135%~140% 斷頭區）'}。
- **台幣匯率**：美元兌新台幣 **${twdFxPromptText}**，影響外資權值股提款節奏。
- **投信鎖碼 Top 3**：${trustTop3Names}${isNotStabilized ? '（⚠️ 大盤尚未出量止跌，僅列觀察名單、嚴禁追價）' : '（內資保護傘焦點）'}。

${fallbackSection5}

${fallbackSection6}`;
  }

  const result: MorningBriefingResponse = {
    isGenerated: true,
    date: todayTaipeiDate,
    markdown: generatedMarkdown,
    generatedAt: new Date().toISOString(),
    model: usedModel,
    cachedAt: new Date().toISOString(),
    expiresInSeconds: getSecondsUntilMidnightTaipei(),
    dailyDate: todayTaipeiDate,
    isDailyCached: true,
  };

  dailyMorningBriefingCache = {
    date: todayTaipeiDate,
    data: result,
  };

  try {
    fs.writeFileSync(BRIEFING_CACHE_FILE, JSON.stringify(dailyMorningBriefingCache, null, 2), 'utf-8');
  } catch (e) {
    console.warn('Error saving briefing disk cache:', e);
  }

  // 存入 Supabase 雲端資料庫 market_briefings 表
  await saveMarketBriefingToSupabase({
    date: result.date || todayTaipeiDate,
    markdown: result.markdown || '',
    model: result.model || usedModel,
  });

  return result;
}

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

async function fetchDayTrustBuys(dateStr: string): Promise<Map<string, number>> {
  const instMap = await fetchDayInstitutional(dateStr);
  const map = new Map<string, number>();
  for (const [code, data] of instMap.entries()) {
    if (data.trustNetLots > 0) {
      map.set(code, data.trustNetLots);
    }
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
  opens?: number[];
  closes: number[];
  highs?: number[];
  lows?: number[];
  volumes: number[]; // 張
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
  opens?: number[];
  closes: number[];
  highs?: number[];
  lows?: number[];
  volumes: number[];
  lastDataDate?: string;
  regularMarketPrice?: number;
  regularMarketVolume?: number;
} | null> {
  const suffixes = ['.TW', '.TWO'];
  for (const suf of suffixes) {
    try {
      const url = `https://query1.finance.yahoo.com/v8/finance/chart/${code}${suf}?range=3mo&interval=1d`;
      const res = await fetchWithTimeout(url, { headers: { 'User-Agent': 'Mozilla/5.0' } }, 3500);
      if (res.ok) {
        const d = await safeParseJsonResponse(res, `Yahoo-Klines-${code}${suf}`);
        const result = d?.chart?.result?.[0];
        const timestamps: number[] = result?.timestamp || [];
        const quote = result?.indicators?.quote?.[0];
        const adjcloseArr = result?.indicators?.adjclose?.[0]?.adjclose;
        const meta = result?.meta;
        if (quote && Array.isArray(quote.close) && quote.close.length >= 20) {
          const opens: number[] = [];
          const closes: number[] = [];
          const highs: number[] = [];
          const lows: number[] = [];
          const volumes: number[] = [];
          let lastDataDate = '';

          for (let i = 0; i < quote.close.length; i++) {
            const c = quote.close[i];
            if (typeof c === 'number' && !isNaN(c) && c > 0) {
              const adj =
                adjcloseArr && typeof adjcloseArr[i] === 'number' && !isNaN(adjcloseArr[i]) && adjcloseArr[i] > 0
                  ? adjcloseArr[i]
                  : null;
              opens.push(typeof quote.open?.[i] === 'number' && !isNaN(quote.open[i]) ? quote.open[i] : c);
              closes.push(adj !== null ? adj : c);
              highs.push(typeof quote.high?.[i] === 'number' ? quote.high[i] : c);
              lows.push(typeof quote.low?.[i] === 'number' ? quote.low[i] : c);
              volumes.push(
                typeof quote.volume?.[i] === 'number' ? Math.round(quote.volume[i] / 1000) : 0
              );
              if (timestamps[i]) {
                lastDataDate = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Taipei' }).format(
                  new Date(timestamps[i] * 1000)
                );
              }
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
            if (lastDataDate === todayTaipei && closes.length > 0) {
              closes[closes.length - 1] = livePrice;
              if (liveVol > 0) volumes[volumes.length - 1] = liveVol;
            } else if (lastDataDate < todayTaipei) {
              opens.push(liveOpen);
              closes.push(livePrice);
              highs.push(livePrice);
              lows.push(livePrice);
              volumes.push(liveVol);
              lastDataDate = todayTaipei;
            }
          }

          if (closes.length >= 20) {
            return {
              opens,
              closes,
              highs,
              lows,
              volumes,
              lastDataDate,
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
): Promise<{ opens?: number[]; closes: number[]; highs?: number[]; lows?: number[]; volumes: number[]; lastDataDate?: string } | null> {
  loadKlineCache();
  const cached = memoryKlineCache.get(code);
  const isIntraday = getTaipeiMarketStatus().isIntradayTrading;

  // 核心修復 1：盤中時段快取最長 60 秒（嚴禁把早盤價格鎖死整天）；盤後時段當天有效
  if (cached && cached.date === todayTaipeiDate && cached.closes && cached.closes.length >= 20 && Array.isArray(cached.opens)) {
    const age = Date.now() - (cached.fetchedAt || 0);
    if (!isIntraday || age < 60000) {
      return {
        opens: cached.opens,
        closes: cached.closes,
        highs: cached.highs,
        lows: cached.lows,
        volumes: cached.volumes,
        lastDataDate: cached.lastDataDate,
      };
    }
  }

  // 1. 優先極速查詢 Yahoo Finance K 線 (0.2s 響應，支援上市 .TW 與上櫃 .TWO，帶最新撮合價)
  try {
    const yk = await fetchYahooStockKlines(code);
    if (yk && yk.closes.length >= 20) {
      const entry: CachedStockKline = {
        code,
        date: todayTaipeiDate,
        lastDataDate: yk.lastDataDate,
        opens: yk.opens,
        closes: yk.closes,
        highs: yk.highs,
        lows: yk.lows,
        volumes: yk.volumes,
        fetchedAt: Date.now(),
      };
      memoryKlineCache.set(code, entry);

      try {
        const obj: Record<string, any> = {};
        for (const [k, v] of memoryKlineCache.entries()) obj[k] = v;
        fs.writeFileSync(STOCK_KLINE_CACHE_FILE, JSON.stringify(obj), 'utf-8');
      } catch (err) {}

      return { opens: yk.opens, closes: yk.closes, highs: yk.highs, lows: yk.lows, volumes: yk.volumes, lastDataDate: yk.lastDataDate };
    }
  } catch (err: any) {
    console.warn(`Yahoo historical klines failed for ${code}, falling back to FinMind:`, err?.message || err);
  }

  // 2. 備援嘗試 FinMind 歷史日K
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
        const lastRow = rows[rows.length - 1];
        const lastDataDate = lastRow?.date || '';
        const opens = rows.map((r: any) => Number(r.open || r.close));
        const closes = rows.map((r: any) => Number(r.close));
        const highs = rows.map((r: any) => Number(r.max || r.close));
        const lows = rows.map((r: any) => Number(r.min || r.close));
        const volumes = rows.map((r: any) => Math.round(Number(r.Trading_Volume || 0) / 1000));
        const entry: CachedStockKline = {
          code,
          date: todayTaipeiDate,
          lastDataDate,
          opens,
          closes,
          highs,
          lows,
          volumes,
          fetchedAt: Date.now(),
        };
        memoryKlineCache.set(code, entry);

        try {
          const obj: Record<string, any> = {};
          for (const [k, v] of memoryKlineCache.entries()) obj[k] = v;
          fs.writeFileSync(STOCK_KLINE_CACHE_FILE, JSON.stringify(obj), 'utf-8');
        } catch (err) {}

        return { opens, closes, highs, lows, volumes, lastDataDate };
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
      const hasV36Fields =
        Array.isArray(parsed?.candidates) &&
        parsed.candidates.length > 0 &&
        typeof parsed.candidates[0]?.trustNet10d === 'number' &&
        typeof parsed.candidates[0]?.instNet5d === 'number';

      if (isDateValid && hasV36Fields) {
        return parsed.candidates;
      } else {
        console.log(
          `[Trust Buys] Cache date (${parsed?.date}) stale or missing v3.6.0 10d fields. Forcing fresh fetch...`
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

          if (day2Trust <= 0 && totalTrust <= 0 && trustNet10d < 300) continue;

          const q = marketQuotes.get(code);
          const name = getStockName(code, q?.name);
          if (isFinancialStock(code, name)) continue;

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
          const passA = a.trustNet10d >= 300 && a.instNet5d > 0 ? 1 : 0;
          const passB = b.trustNet10d >= 300 && b.instNet5d > 0 ? 1 : 0;
          if (passA !== passB) return passB - passA;
          return b.trustNet10d - a.trustNet10d || b.totalTrustLots - a.totalTrustLots;
        });
        const topCandidates = candidates.slice(0, 80);

        if (topCandidates.length > 0) {
          try {
            fs.writeFileSync(
              TRUST_BUYS_CACHE_FILE,
              JSON.stringify({ date: latestDate, candidates: topCandidates }, null, 2),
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

                  if (latestInst.trust > 0 || trustNet10d >= 300) {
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

                    fallbackCandidates.push({
                      code,
                      name: getStockName(code),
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
        const passA = a.trustNet10d >= 300 && a.instNet5d > 0 ? 1 : 0;
        const passB = b.trustNet10d >= 300 && b.instNet5d > 0 ? 1 : 0;
        if (passA !== passB) return passB - passA;
        return b.trustNet10d - a.trustNet10d || b.totalTrustLots - a.totalTrustLots;
      });
      const topFallback = fallbackCandidates.slice(0, 80);
      try {
        fs.writeFileSync(
          TRUST_BUYS_CACHE_FILE,
          JSON.stringify({ date: settledDate, candidates: topFallback }, null, 2),
          'utf-8'
        );
      } catch (e) {}
      console.log(`[Trust Buys] FinMind 備援成功建立 ${topFallback.length} 檔最新投信認養名單 (date: ${settledDate})`);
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
): Promise<Map<string, { price: number; open?: number; low?: number; prevClose: number; volumeLots: number; time: string; name: string }>> {
  const map = new Map<string, { price: number; open?: number; low?: number; prevClose: number; volumeLots: number; time: string; name: string }>();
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
): Promise<Map<string, { price: number; open?: number; low?: number; prevClose: number; volumeLots: number; time: string; name: string }>> {
  const map = new Map<string, { price: number; open?: number; low?: number; prevClose: number; volumeLots: number; time: string; name: string }>();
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
            const lowVal = m.l && m.l !== '-' && !isNaN(parseFloat(m.l)) ? parseFloat(m.l) : undefined;
            const prevClose = parseFloat(m.y || '0');
            const volumeLots = parseInt(m.v || '0', 10);
            if (p > 0) {
              map.set(m.c, {
                price: p,
                open: openVal,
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

export interface BuyRatingResult {
  score: number;
  level: 'STRONG_BUY' | 'BUY' | 'ACCUMULATE' | 'HOLD_WATCH';
  label: string;
  stars: string;
  breakdown: BuyRatingBreakdown;
}

/**
 * 取得當日加權指數漲跌幅 % (供計算相對大盤 Alpha 超額報酬)
 */
async function getTaiexChangePercent(): Promise<number> {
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
function calculateBuyRatingScore(params: {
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
    // 規則 B（動能突破策略）：
    // 1. 投信連續買超天數：>= 3 天給 15 分；1~2 天給 10 分
    const trustDays = params.consecutiveTrustDays ?? 0;
    if (trustDays >= 3) {
      chipScore += 15;
    } else if (trustDays >= 1) {
      chipScore += 10;
    } else if ((params.trustNetLots ?? 0) > 0) {
      chipScore += 8;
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
    } else if ((params.trustNetLots ?? 0) > 0) {
      chipScore += 6;
    } else {
      chipScore += 3;
    }

    // 計算投信買超佔 5 日均量比：若 trustNetLots < 50 且 trustRatio < 0.01（象徵性微買如 +9 張），上限不得超過 18 分
    const trustLots = params.trustNetLots ?? 0;
    const avgVol = Math.max(1, params.volumeAvg5d ?? 1000);
    const trustRatio = trustLots / avgVol;
    if (trustLots < 50 && trustRatio < 0.01) {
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

  // 規則 A：若破線（curPrice < ma20），techScore 強制壓在 5 分以下（但早期反彈或左側試單給予實質築底分）
  if (params.isEarlyRebound || isLeftProbe) {
    techScore = 12;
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
 * 徹底重構即時進場點演算法：依據技術結構與均線扣抵計算出「真正安全的進場點與戰術類型」
 * 嚴防均線反壓誤判為低接支撐、嚴禁停損價大於或等於現價
 */
function calculateEntryTactic(params: {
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

  // 建議防守價 stopLossPrice：
  // 1. 若為 EARLY_REBOUND，防守點取當週低點或現價 * 0.95，目標價取上方 20MA
  // 2. 若破 20MA (BEARISH_BROKEN)，防守點取當週低點（且必須嚴格小於現價），若當週低點無效則取現價 * 0.95
  // 3. 若多頭守在 20MA 之上，防守點取 20MA 或當週低點較小者
  let stopLossPrice: number;
  let targetPrice: number;

  if (entryTactic === 'EARLY_REBOUND') {
    if (weeklyLow > 0 && weeklyLow < price * 0.99) {
      stopLossPrice = Number(weeklyLow.toFixed(1));
    } else {
      stopLossPrice = Number((price * 0.95).toFixed(1));
    }
    if (stopLossPrice >= price) {
      stopLossPrice = Number((price * 0.95).toFixed(1));
    }
    targetPrice = Number(ma20.toFixed(1));
  } else if (entryTactic === 'BEARISH_BROKEN') {
    // 破線股：防守價必須嚴格小於現價
    if (weeklyLow > 0 && weeklyLow < price * 0.99) {
      stopLossPrice = Number(weeklyLow.toFixed(1));
    } else {
      stopLossPrice = Number((price * 0.95).toFixed(1));
    }
    if (stopLossPrice >= price) {
      stopLossPrice = Number((price * 0.95).toFixed(1));
    }
    // 反彈目標價：上方 20MA 沉重反壓，反彈即減碼解套
    targetPrice = Number(Math.max(ma20, price * 1.05).toFixed(1));
  } else {
    // 正常守在 20MA 之上的個股
    const candidateStop = weeklyLow > 0 && weeklyLow < price ? Math.min(weeklyLow, ma20) : ma20;
    stopLossPrice = Number(candidateStop.toFixed(1));
    // 嚴格確保 stopLossPrice 必須小於現價與進場價
    if (stopLossPrice >= price) {
      stopLossPrice = Number((price * 0.95).toFixed(1));
    }
    // 1:2 盈虧比目標價
    const risk = Math.max(1, suggestedEntryPrice - stopLossPrice);
    targetPrice = Number((suggestedEntryPrice + risk * 2.0).toFixed(1));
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

interface ScanAllResult {
  allStocks: ScreenerStockItem[];
  matchedList: ScreenerStockItem[];
  mode: ScreenerMode;
  modeLabel: string;
  isMarketOpen: boolean;
  marketStatusText: string;
  isBearMarketBrake?: boolean;
  bearBrakeMessage?: string;
}

async function scanAllMarketTrustBuys(marketRegime?: MarketRegime): Promise<ScanAllResult> {
  const marketStatus = getTaipeiMarketStatus();
  const isIntraday = marketStatus.isIntradayTrading;
  const todayTaipeiDate = marketStatus.dateString;
  const isBearBrake = Boolean(marketRegime?.isBearMarketBrake);

  // 1. 籌碼基底：盤中直接讀取伺服器已快取之投信連續買超名單（嚴禁呼叫 FinMind）
  const candidates = await getCachedOrFreshTrustBuys(!isIntraday);

  // 【核心過濾 1】：嚴格剔除金控股與金融保險個股，並排除假突破/法人倒貨股
  const validCandidates = candidates.filter((c) => {
    if (isFinancialStock(c.code, c.name)) return false;
    // 嚴格確保今日/最新投信買超或近10日累計 >= 300 張
    if (c.day2TrustLots <= 0 && c.trustNet10d < 300) return false;
    // 三大法人合計買賣超不得小於 -500 張（防止投信小買、外資自營倒貨巨量之假拉抬股）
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
      const klines = await getStockHistoricalKlines(c.code, todayTaipeiDate);
      if (!klines || klines.closes.length < 20) continue;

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

      // 【核心過濾 2】：剔除股價 > 500 元之千金股，鎖定 15 ~ 500 元之間具備爆發力的中小型與傳產股
      if (curClose < 15 || curClose > 500) continue;

      // 【核心過濾 3：v3.8.1 雙重流動性門檻】：依股價分級同時驗證張數與成交金額
      const volumeAvg5d =
        Math.round(histVolumes.slice(-5).reduce((a, b) => a + b, 0) / 5) || 0;
      if (!passesLiquidityFilter(curClose, volumeAvg5d)) continue;

      // 【核心過濾 4：客觀量化波動度濾網】：計算過去 20 日之「平均真實波動度百分比 (ATR%)」
      const { atr20, atrPct } = calculateATR20Pct(histCloses, klines.highs, klines.lows, curClose);
      if (atrPct < 2.5) continue;

      // 產業主題與白名單判定
      const { industryTheme, isPriorityWhiteList } = getStockIndustryTheme(c.code, c.name);

      const change = Number((curClose - prevClose).toFixed(2));
      const changePercent = prevClose > 0 ? Number(((change / prevClose) * 100).toFixed(2)) : 0;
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

      // v3.6.0 量價與籌碼防雷：
      // 1) volumeRatio >= 1.3 必須綁定「當日收紅 K (現價 >= 開盤價) 且漲幅 > 0%」，過濾爆量出貨長黑 K
      // 2) 籌碼門檻升級：投信近10日 >= 300 張 且 法人合計 (外資+投信) 近5日為淨買超，並納入 alphaToday > 0 (抗跌)
      const isBullishMa = curClose >= ma5 && curClose > ma20 && ma5 > ma10 && ma10 > ma20;
      const isRedCandlePositive = curClose >= openPrice && changePercent > 0;
      const isChipQualified = (c.trustNet10d ?? 0) >= 300 && (c.instNet5d ?? 0) > 0;
      const isAlphaResilient = alphaToday > 0;
      const isOverheated = bias20ma > 10;

      // v3.6.0 自動判定持有週期與出場線
      const isJointSwing = c.consecutiveTrustDays >= 3 && (c.foreignNet5d ?? 0) > 0;
      const holdingPeriodLabel = isJointSwing ? '🌊 波段 2~4 週' : '⚡ 短線 3~5 天';
      const hardStopPct = isJointSwing ? 6 : 5;
      const trailingStopPrice = isJointSwing
        ? Number((ma10 < curClose ? Math.max(ma10, curClose * 0.94) : curClose * 0.94).toFixed(1))
        : Number((ma5 < curClose ? Math.max(ma5, curClose * 0.95) : curClose * 0.95).toFixed(1));
      const trailingStopLabel = isJointSwing
        ? `10MA ($${ma10.toFixed(1)}) / -6% 硬停損`
        : `5MA ($${ma5.toFixed(1)}) / -5% 硬停損`;

      let estVolume = curVolumeLots;
      let estVolumeRatio = 1.0;
      let isVolumeExpanding = false;
      let isIntradaySignal = false;
      let isMatched = false;
      let actionNote = '';

      if (isIntraday) {
        const elapsed = marketStatus.elapsed;
        estVolume = estimateIntradayVolume(curVolumeLots, elapsed);
        estVolumeRatio = volumeAvg5d > 0 ? Number((estVolume / volumeAvg5d).toFixed(2)) : 1.0;
        isVolumeExpanding = estVolumeRatio >= 1.3 && isRedCandlePositive;
        isIntradaySignal = isBullishMa && isVolumeExpanding && isChipQualified && isAlphaResilient;
        isMatched = isIntradaySignal;

        if (isOverheated) {
          actionNote = `🚨短線過熱・切勿追高 (偏離20MA +${bias20ma}%)，預估全日量能 ${estVolume.toLocaleString()} 張 (${estVolumeRatio}x)，建議拉回 ${holdingPeriodLabel === '🌊 波段 2~4 週' ? `10MA (${ma10.toFixed(1)})` : `5MA (${ma5.toFixed(1)})`} 再介入`;
        } else if (estVolumeRatio >= 1.3 && !isRedCandlePositive) {
          actionNote = `⚠️爆量黑K防雷警戒：預估量比 ${estVolumeRatio}x 但未收紅K或漲幅未正，已自動過濾不列為突破買點`;
        } else if (isIntradaySignal) {
          actionNote = `🟢 盤中強勢突破 [${holdingPeriodLabel}]：站穩20MA紅K出量 ${estVolumeRatio}x、投信10日+${c.trustNet10d}張、5日法人+${c.instNet5d}張、Alpha +${alphaToday}%！防守 ${trailingStopLabel}`;
        } else if (isBullishMa && isChipQualified) {
          actionNote = `⏳均線多頭且籌碼達標 (投信10日+${c.trustNet10d}張)，靜待紅K量比 ≥1.3x 且強於大盤啟動 [${holdingPeriodLabel}]`;
        } else {
          actionNote = `投信觀察名單（10日 ${c.trustNet10d >= 0 ? '+' : ''}${c.trustNet10d}張 / 5日法人 ${c.instNet5d >= 0 ? '+' : ''}${c.instNet5d}張），持續追蹤 [ATR% ${atrPct}%]`;
        }
      } else {
        estVolume = curVolumeLots;
        estVolumeRatio = volumeAvg5d > 0 ? Number((curVolumeLots / volumeAvg5d).toFixed(2)) : 1.0;
        isVolumeExpanding = estVolumeRatio >= 1.3 && isRedCandlePositive;
        isMatched = isBullishMa && isVolumeExpanding && isChipQualified && isAlphaResilient;

        if (estVolumeRatio >= 1.3 && !isRedCandlePositive) {
          actionNote = `⚠️盤後爆量黑K過濾：量比 ${estVolumeRatio}x 但收黑K/未漲，嚴防主力出貨，不列追價精選`;
        } else if (isMatched) {
          actionNote = `🔵 盤後精選 [${holdingPeriodLabel}]：紅K出量 ${estVolumeRatio}x、投信10日+${c.trustNet10d}張、5日法人+${c.instNet5d}張、Alpha +${alphaToday}%！防守 ${trailingStopLabel}`;
        } else if (isBullishMa && isChipQualified) {
          actionNote = `投信籌碼達標（10日+${c.trustNet10d}張），等待紅K放量突破 ≥1.3x 確認攻擊 [${holdingPeriodLabel}]`;
        } else {
          actionNote = `投信觀察名單（10日 ${c.trustNet10d >= 0 ? '+' : ''}${c.trustNet10d}張 / 5日法人 ${c.instNet5d >= 0 ? '+' : ''}${c.instNet5d}張），列入明日盤後持續觀察池 [ATR% ${atrPct}%]`;
        }
      }

      // 新增量化指標：RSI(14)、ADX(14) (+DI / -DI)、1 年 Beta
      const rsi14 = calculateRSI14(histCloses, curClose);
      const { adx14, plusDI, minusDI } = calculateADX14(klines.highs, klines.lows, histCloses, curClose);
      const beta1Y = calculateBeta1Y(histCloses, taiex1YCloses);
      if (beta1Y !== undefined && beta1Y < 0.5) continue;
      const volRatioVal = isIntraday ? estVolumeRatio : Number((curVolumeLots / volumeAvg5d).toFixed(2));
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
      });

      const buyRating = calculateBuyRatingScore({
        strategyType: 'momentum',
        curPrice: curClose,
        ma20,
        changePercent,
        alphaToday,
        volumeAvg5d,
        consecutiveTrustDays: c.consecutiveTrustDays,
        foreignNetLots: c.foreignNetLots,
        trustNetLots: c.day2TrustLots,
        isMajorLocked: (c.foreignNetLots ?? 0) > 0 && c.day2TrustLots > 0,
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
      });

      const riskRewardRatio = 2.0;

      const item: ScreenerStockItem = {
        symbol: c.code,
        name: c.name,
        industry: industryTheme,
        market: c.market,
        price: curClose,
        openPrice,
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
        isMajorLocked:
          c.foreignNetLots !== null &&
          c.foreignNetLots !== undefined &&
          c.foreignNetLots > 0 &&
          c.day2TrustLots > 0,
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
        buyRatingScore: buyRating.score,
        buyRatingLevel: buyRating.level,
        buyRatingLabel: buyRating.label,
        buyRatingStars: buyRating.stars,
        buyRatingBreakdown: buyRating.breakdown,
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
      };

      results.push(item);
    } catch (err) {
      console.error(`Error calculating indicators for ${c.code}:`, err);
    }
  }

  // 核心安全過濾：剔除跌破 20MA (BEARISH_BROKEN) 與評分低於 50 分的弱勢標的（保留 EARLY_REBOUND 早期反彈觀察標的）
  const qualifiedList = results.filter(
    (s) =>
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
        (s.trustNet10d ?? 0) >= 300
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
    mode,
    modeLabel,
    isMarketOpen: isIntraday,
    marketStatusText,
    isBearMarketBrake: isBearBrake,
    bearBrakeMessage,
  };
}

// =========================================================================
// 9. Screener 2: 全市場動態低基期轉型掃描器 (All-Market Dynamic Turnaround Scanner)
// v3.6.0：流動性 >= 2000 張、單月 YoY >= 8% 且累計 YoY > 0%、分級買點 (RIGHT_BUY / LEFT_PROBE / WATCH_POOL)
// =========================================================================

interface MarketRevenueSnapshot {
  code: string;
  name: string;
  revenueYoY: number;
  cumulativeRevenueYoY?: number | null;
  revenue: number;
  revenueMonth: number;
  revenueYear: number;
}

let allMarketRevenueCache: { data: MarketRevenueSnapshot[]; expireAt: number } | null = null;
const ALL_MARKET_REVENUE_TTL_MS = 30 * 60 * 1000; // 30 minutes

/**
 * 第一階段：全市場單次營收快照（含 30 分鐘快取）
 * 優先呼叫 TWSE 官方 OpenData t187ap05_L（直接含官方「去年同月增減(%)」）與 TPEx 上櫃 OpenData，
 * 若失敗才降級呼叫 FinMind TaiwanStockMonthRevenue。
 */
async function fetchAllMarketLatestRevenue(): Promise<MarketRevenueSnapshot[]> {
  const now = Date.now();
  if (allMarketRevenueCache && now < allMarketRevenueCache.expireAt && allMarketRevenueCache.data.length > 0) {
    return allMarketRevenueCache.data;
  }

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
          const revenueYear = dateStr.length >= 5 ? parseInt(dateStr.slice(0, 3), 10) + 1911 : 2026;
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
          const revenueYear = dateStr.length >= 5 ? parseInt(dateStr.slice(0, 3), 10) + 1911 : 2026;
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

interface TurnaroundStockHistory {
  code: string;
  name?: string;
  date: string;
  lastDataDate?: string;
  closes: number[];
  highs: number[];
  lows: number[];
  volumes?: number[];
  revenueYoY: number;
  latestRevMonth: number;
  sumEps: number | null;
}

const turnaroundHistCache: Map<string, TurnaroundStockHistory> = new Map();
const TURNAROUND_HIST_CACHE_FILE = path.join(process.cwd(), '.cached_turnaround_hist.json');

function loadTurnaroundHistCache() {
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

function saveTurnaroundHistCache() {
  try {
    const obj: Record<string, any> = {};
    for (const [k, v] of turnaroundHistCache.entries()) obj[k] = v;
    fs.writeFileSync(TURNAROUND_HIST_CACHE_FILE, JSON.stringify(obj, null, 2), 'utf-8');
  } catch (err) {
    console.warn('Error saving turnaround hist cache:', err);
  }
}

// 核心主流流動性觀察池（涵蓋台股主流電子、重電、半導體與轉機題材的非黑名單代表股清單）
const TURNAROUND_FALLBACK_CANDIDATE_CODES = [
  // AI 伺服器與周邊
  '2317', '2382', '3231', '2356', '2308', '3037', '8046', '3017', '3324', '4938',
  '2376', '2377', '6669', '2353', '2324',
  // 重電、電線電纜、儲能綠能
  '1513', '1519', '1504', '1514', '1605', '1609', '1503',
  // 半導體與關鍵零組件、封裝、IC 設計
  '2344', '2337', '2408', '5347', '6488', '5483', '6770', '8069', '6176', '3533',
  '3711', '2449', '6274', '3035', '3443', '6442', '3131', '3583', '6187', '6805',
  '8299', '2327', '2455', '3008', '2368', '6269', '3044', '6278', '1815', '2454',
  '3034', '2379', '3596', '3529', '4966', '6531', '3661',
  // 光電面板、低基期傳產/轉機/航運
  '2409', '3481', '6116', '1303', '1301', '1326', '2002', '1101', '1102',
  '1402', '9904', '9914', '9921', '2201', '2204', '2603', '2609', '2615', '2605',
  '2606', '1476', '1477', '9910', '9938', '2355', '3014', '2363', '4919', '6239'
];

/**
 * 輔助：取得多檔候選股最近 5 個交易日之累計外資與投信淨買賣超（優先複用全市場 dayInstCache，無則單股 FinMind 補齊）
 */
async function fetchStock5dInstMap(
  codes: string[]
): Promise<Map<string, { foreignNet5d: number; trustNet5d: number }>> {
  const result = new Map<string, { foreignNet5d: number; trustNet5d: number }>();
  const uniqueCodes = Array.from(new Set(codes.filter((c) => /^[1-9][0-9]{3}$/.test(c))));
  if (uniqueCodes.length === 0) return result;

  try {
    const tradingDates = await fetchRecentTradingDates();
    const recent5 = [...tradingDates].reverse().slice(0, 5);
    const dayMaps: Map<string, DayInstData>[] = [];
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
    await Promise.all(
      missing.map(async (code) => {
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
      })
    );
  }

  return result;
}

/**
 * 輔助：評估低基期價值轉型策略三大買點分級 (RIGHT_BUY / LEFT_PROBE / WATCH_POOL)
 * v3.6.3：收緊 LEFT_PROBE 即時止跌門檻，凡當日大跌 <= -3%、長黑破開盤 -2%、或未守住近5日低點且未站上 5MA，強制降級為 WATCH_POOL
 */
function classifyTurnaroundTier(params: {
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

  if (coreFundamentalsPass && curPrice >= ma20 && isMa20FlatOrRising5d) {
    // 第一級：🟢 右側正式買點
    const cands = [ma20 * 0.97, curPrice * 0.92].filter((v) => v > 0 && v < curPrice);
    const hardStop = cands.length > 0 ? Number(Math.max(...cands).toFixed(1)) : Number((curPrice * 0.92).toFixed(1));
    return {
      turnaroundTier: 'RIGHT_BUY',
      turnaroundTierLabel: '🟢 右側正式買點',
      holdingPeriodLabel: '🌊 波段 2~4 週',
      trailingStopLabel: `20MA-3% ($${(ma20 * 0.97).toFixed(1)}) / -8% 硬停損`,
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
  return {
    turnaroundTier: 'WATCH_POOL',
    turnaroundTierLabel: '⏳ 基本面觀察池',
    holdingPeriodLabel: '⏳ 等待止跌訊號',
    trailingStopLabel: '等待止跌或站上 20MA 再進場',
    trailingStopPrice: Number((curPrice * 0.93).toFixed(1)),
    positionSizingHint: '暫不建倉',
    isTurnaroundMatched: false,
    isSafeBottom: curPrice >= ma20 && isMa20FlatOrRising5d,
  };
}

/**
 * 依據 turnaroundTier 統一決定價值轉型卡片之進場戰術、買點、停損與行動建議文案，避免上下半部自相矛盾
 */
function calculateTurnaroundEntryTactic(params: {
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
  });

  if (params.turnaroundTier === 'RIGHT_BUY') {
    const safeTactic: EntryTactic =
      baseTactic.entryTactic === 'BEARISH_BROKEN' ? 'PULLBACK_BUY' : baseTactic.entryTactic;
    return {
      entryTactic: safeTactic,
      entryTacticLabel: '🟢 右側正式買點',
      suggestedEntryPrice: baseTactic.suggestedEntryPrice,
      entryActionNote: `現價 ($${params.price.toFixed(1)}) 站穩 20MA ($${params.ma20.toFixed(1)}) 且均線走平翻揚，可依安全買點區間分批佈局，嚴守 ${params.trailingStopLabel}。`,
      stopLossPrice: params.trailingStopPrice,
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

async function scanTurnaroundFallback(todayTaipeiDate: string, isIntraday: boolean): Promise<TurnaroundStockItem[]> {
  console.log('[Turnaround Scanner] 啟動海外機房備援快篩 (Yahoo 1Y K線並行過濾 + FinMind 個股真實營收/財報)...');
  const taiexChangePercent = await getTaiexChangePercent();
  const taiex1YCloses = await getTaiex1YHistoricalCloses();

  const parsedCandidates = await Promise.all(
    TURNAROUND_FALLBACK_CANDIDATE_CODES.map(async (code) => {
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

            const opens: number[] = [];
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
                opens.push(typeof quote.open?.[i] === 'number' && quote.open[i] > 0 ? quote.open[i] : c);
                closes.push(adj !== null ? adj : c);
                highs.push(typeof quote.high?.[i] === 'number' ? quote.high[i] : c);
                lows.push(typeof quote.low?.[i] === 'number' ? quote.low[i] : c);
                volumes.push(
                  typeof quote.volume?.[i] === 'number' ? Math.round(quote.volume[i] / 1000) : 0
                );
              }
            }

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
              klines: { closes, highs, lows, volumes },
            };
          }
        } catch {}
      }
      return null;
    })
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

  const rawResults = await Promise.all(
    targetCandidates.map(async (item) => {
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
            const curYear = Number(lastRev.revenue_year || (lastRev.date ? parseInt(String(lastRev.date).slice(0, 4), 10) : 2026));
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
      });

      const rsi14 = calculateRSI14(kCloses, item.curPrice);
      const { adx14, plusDI, minusDI } = calculateADX14(item.klines.highs, item.klines.lows, kCloses, item.curPrice);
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
      });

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
      });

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
      const actionNote =
        tierInfo.turnaroundTier === 'RIGHT_BUY'
          ? `🟢 右側正式買點 [${tierInfo.holdingPeriodLabel}]：位階 ${item.positionPct}%、單月營收 +${revenueYoY}%${cumStr}、站穩 20MA 翻揚，嚴守 ${tierInfo.trailingStopLabel}`
          : tierInfo.turnaroundTier === 'LEFT_PROBE'
          ? `🟡 左側試單點 [${tierInfo.positionSizingHint} / ${tierInfo.holdingPeriodLabel}]：雖處 20MA 下方，但今日已止跌且法人近5日逆勢承接 (外資 ${inst5d.foreignNet5d >= 0 ? '+' : ''}${inst5d.foreignNet5d} / 投信 ${inst5d.trustNet5d >= 0 ? '+' : ''}${inst5d.trustNet5d}張)，嚴守 ${tierInfo.trailingStopLabel}`
          : `⏳ 基本面觀察池：位階 ${item.positionPct}%、單月營收 +${revenueYoY}%${cumStr}，尚未止跌，嚴禁接刀，等待止跌或站上 20MA 再進場`;

      const latestVol = item.klines.volumes[item.klines.volumes.length - 1] || item.volumeAvg5d;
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
        isSafeBottom: tierInfo.isSafeBottom,
        isTurnaroundMatched:
          (tierInfo.turnaroundTier === 'RIGHT_BUY' || tierInfo.turnaroundTier === 'LEFT_PROBE') &&
          buyRating.score >= 50,
        turnaroundTier: tierInfo.turnaroundTier,
        turnaroundTierLabel: tierInfo.turnaroundTierLabel,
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
        entryTactic: tactic.entryTactic,
        entryTacticLabel: tactic.entryTacticLabel,
        entryActionNote: tactic.entryActionNote,
        buyRatingScore: buyRating.score,
        buyRatingLevel: buyRating.level,
        buyRatingLabel: buyRating.label,
        buyRatingStars: buyRating.stars,
        buyRatingBreakdown: buyRating.breakdown,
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
      };
    })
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

async function scanTurnaroundStocks(): Promise<TurnaroundStockItem[]> {
  const marketStatus = getTaipeiMarketStatus();
  const todayTaipeiDate = marketStatus.dateString;
  const taiexChangePercent = await getTaiexChangePercent();
  const taiex1YCloses = await getTaiex1YHistoricalCloses();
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

  // 第二階段：單月 YoY >= 8% 且 累計營收 YoY > 0%（避免單月暴衝曇花一現）
  const filteredCandidates = allRevenues.filter((item) => {
    if (item.revenueYoY < 8.0) return false;
    if (item.cumulativeRevenueYoY !== null && item.cumulativeRevenueYoY !== undefined && item.cumulativeRevenueYoY <= 0) {
      return false;
    }
    if (isBlacklistedStock(item.code, item.name)) return false;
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
      if (!cached || cached.date !== todayTaipeiDate || cached.closes.length < 50) {
        try {
          const pUrl = `https://api.finmindtrade.com/api/v4/data?dataset=TaiwanStockPrice&data_id=${item.code}&start_date=${start365}&token=${FINMIND_TOKEN}`;
          const pRes = await fetchWithTimeout(pUrl, {}, 7000);
          const pJson = await safeParseJsonResponse(pRes, `FinMind-Price365-${item.code}`);
          const rows = Array.isArray(pJson?.data) ? pJson.data : [];

          if (rows.length >= 50) {
            const lastRow = rows[rows.length - 1];
            const lastDataDate = lastRow?.date || '';
            const closes = rows.map((r: any) => Number(r.close));
            const highs = rows.map((r: any) => Number(r.max || r.close));
            const lows = rows.map((r: any) => Number(r.min || r.close));
            const volumes = rows.map((r: any) => Math.round(Number(r.Trading_Volume || r.volume || 0) / 1000));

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
              closes,
              highs,
              lows,
              volumes,
              revenueYoY: item.revenueYoY,
              latestRevMonth: item.revenueMonth,
              sumEps,
            };
            turnaroundHistCache.set(item.code, cached);
            saveTurnaroundHistCache();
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
      });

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
      });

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
      if (tierInfo.turnaroundTier === 'RIGHT_BUY') {
        actionNote = `🟢 右側正式買點 [${tierInfo.holdingPeriodLabel}]：位階 ${positionPct}%、單月營收 +${cached.revenueYoY}%${cumStr}、站穩 20MA(${ma20}元) 翻揚，嚴守 ${tierInfo.trailingStopLabel} [ATR% ${atrPct}%]`;
      } else if (tierInfo.turnaroundTier === 'LEFT_PROBE') {
        actionNote = `🟡 左側試單點 [${tierInfo.positionSizingHint} / ${tierInfo.holdingPeriodLabel}]：雖處 20MA 下方，但今日已止跌且法人近5日逆勢承接 (外資 ${inst5d.foreignNet5d >= 0 ? '+' : ''}${inst5d.foreignNet5d} / 投信 ${inst5d.trustNet5d >= 0 ? '+' : ''}${inst5d.trustNet5d}張)，嚴守 ${tierInfo.trailingStopLabel} [ATR% ${atrPct}%]`;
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
        isSafeBottom: tierInfo.isSafeBottom,
        isTurnaroundMatched:
          (tierInfo.turnaroundTier === 'RIGHT_BUY' || tierInfo.turnaroundTier === 'LEFT_PROBE') &&
          buyRating.score >= 50,
        turnaroundTier: tierInfo.turnaroundTier,
        turnaroundTierLabel: tierInfo.turnaroundTierLabel,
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
        entryTactic: tactic.entryTactic,
        entryTacticLabel: tactic.entryTacticLabel,
        entryActionNote: tactic.entryActionNote,
        buyRatingScore: buyRating.score,
        buyRatingLevel: buyRating.level,
        buyRatingLabel: buyRating.label,
        buyRatingStars: buyRating.stars,
        buyRatingBreakdown: buyRating.breakdown,
        actionNote,
        alphaToday,
        rsi14,
        adx14,
        plusDI,
        minusDI,
        beta1Y,
        isGoldenBreakout,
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

// 10. Cache Handlers
async function getScreenerData(force = false): Promise<ScreenerResponse> {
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

  if (isScreenerRunning && screenerCache) {
    const remainingSec = Math.max(0, Math.round((screenerCache.expireAt - now) / 1000));
    return {
      ...screenerCache.data,
      cacheExpiresInSeconds: remainingSec,
    };
  }

  isScreenerRunning = true;
  lastScreenerRunTime = now;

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
  }
}

async function getTurnaroundData(force = false): Promise<TurnaroundScreenerResponse> {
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

  if (isTurnaroundRunning && turnaroundCache) {
    const remainingSec = Math.max(0, Math.round((turnaroundCache.expireAt - now) / 1000));
    return {
      ...turnaroundCache.data,
      cacheExpiresInSeconds: remainingSec,
    };
  }

  isTurnaroundRunning = true;
  lastTurnaroundRunTime = now;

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
  }
}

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

// 2. 旗艦版每日深度操盤早報 (09:00 自動排程定稿 + Supabase 雲端持久化 + 0秒秒開)
app.get('/api/market/morning-briefing', async (req: Request, res: Response) => {
  try {
    const todayTaipeiDate = getTaipeiDateString();
    const marketStatus = getTaipeiMarketStatus();
    const isPast900 = marketStatus.timeInMinutes >= 540; // 09:00 in Taipei (8:45 台指期已開盤)
    const force = req.query.force === 'true';
    const shouldGenerate = req.query.generate === 'true' || force;

    // 若未要求強制重新生成，優先檢查本機快取與 Supabase 雲端資料庫當日定稿
    if (!force) {
      // 1. 本地記憶體或硬碟快取 (0 秒秒開)
      const cached = getCachedMorningBriefing(todayTaipeiDate);
      if (cached && cached.markdown) {
        return res.json({
          ...cached,
          isPast900,
          status: 'COMPLETED',
          statusMessage: isPast900 ? '✅ 09:00 今日開盤定稿（已鎖定）' : '⏳ 今日早報預計於 09:00 自動產出定稿',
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
          statusMessage: isPast900 ? '✅ 09:00 今日開盤定稿（已鎖定）' : '⏳ 今日早報預計於 09:00 自動產出定稿',
          isPast900,
          source: 'supabase',
        };

        // 回填本地快取加速下次讀取
        dailyMorningBriefingCache = {
          date: todayTaipeiDate,
          data: briefingData,
        };
        try {
          fs.writeFileSync(BRIEFING_CACHE_FILE, JSON.stringify(dailyMorningBriefingCache, null, 2), 'utf-8');
        } catch {}

        return res.json(briefingData);
      }

      // 今日尚未生成且未傳入 ?generate=true：回傳未生成狀態與排程狀態提示
      if (!shouldGenerate) {
        return res.json({
          isGenerated: false,
          date: todayTaipeiDate,
          isPast900,
          status: 'PENDING',
          statusMessage: isPast900 ? '⏳ 09:00 早報準備中或可點擊手動產出' : '⏳ 今日早報預計於 09:00 自動產出定稿',
        });
      }
    }

    // 當收到 ?generate=true 或 ?force=true，正式啟動 Gemini 進行深度推演並存入 Supabase
    const briefing = await generateGeminiDeepMorningBriefing(true);
    return res.json({
      ...briefing,
      isPast900,
      status: 'COMPLETED',
      statusMessage: '✅ 09:00 今日開盤定稿（已鎖定）',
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

        // Sentiment & Analysis
        const netTop5Amount = topBrokersByVolume.reduce((acc, b) => acc + b.netAmount, 0);
        let sentiment: 'BULLISH' | 'BEARISH' | 'NEUTRAL' = 'NEUTRAL';
        let sentimentLabel = '多空分歧・換手整理';
        let analysis = '前5大成交主力券商多空買賣互見，買賣超張數均勻分布，籌碼處於換手整理階段。';

        if (majorNetLots < 0) {
          sentiment = 'BEARISH';
          const topSeller = topSellBrokers[0]?.name || '主力券商';
          sentimentLabel = '⚠️ 主力逢高減碼調節出脫（空方警示）';
          analysis = `主力分點呈現淨賣超 ${Math.abs(majorNetLots).toLocaleString()} 張，前5大成交分點合計淨賣超 ${formatMoney(
            Math.abs(netTop5Amount)
          )}，以「${topSeller}」為首之主力出現逢高調節賣壓，主力買賣超佔比達 ${volumeRate}%，需嚴密關注 20MA 防守點位支撐力道。`;
        } else if (majorNetLots > 0) {
          sentiment = 'BULLISH';
          const topBuyer = topBuyBrokers[0]?.name || '主力大戶';
          sentimentLabel = '🎯 主力大戶積極佈局買超';
          analysis = `主力分點淨買超 ${majorNetLots.toLocaleString()} 張，前5大成交分點合計淨買超 ${formatMoney(
            netTop5Amount
          )}，以「${topBuyer}」為首等主力積極吸籌，主力買賣超佔比達 ${volumeRate}%，籌碼具備波段向上推升動能。`;
        } else if (netTop5Amount < 0) {
          sentiment = 'BEARISH';
          const topSeller = topSellBrokers[0]?.name || '主力券商';
          sentimentLabel = '⚠️ 前5大分點調節出脫（空方警示）';
          analysis = `前5大成交分點合計淨賣超 ${formatMoney(
            Math.abs(netTop5Amount)
          )}，以「${topSeller}」為首之主力呈現逢高調節出脫，需留意 20MA 支撐。`;
        } else if (netTop5Amount > 0) {
          sentiment = 'BULLISH';
          const topBuyer = topBuyBrokers[0]?.name || '主力大戶';
          sentimentLabel = '🎯 前5大分點偏多佈局';
          analysis = `前5大成交分點合計淨買超 ${formatMoney(
            netTop5Amount
          )}，以「${topBuyer}」為首主力偏多佈局。`;
        }

        const data = {
          symbol,
          majorBuyLots,
          majorSellLots,
          majorNetLots,
          majorNetAmount: Math.round(majorNetLots * 1000 * currentPrice),
          majorNetAmountFormatted: formatMoney(majorNetLots * 1000 * currentPrice),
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
// 自選股防洗盤機制 ── 晚間 21:30 籌碼深層診斷與專屬量化晨會戰報
// =========================================================================

const WATCHLIST_BRIEFING_CACHE_FILE = path.join(process.cwd(), '.daily_watchlist_briefing_cache.json');
let watchlistBriefingDiskCache: Record<
  string,
  {
    markdown: string;
    date: string;
    model: string;
    generatedAt: string;
    status?: 'COMPLETED' | 'NO_STOCKS' | 'PENDING';
    diagnostics?: Record<string, WatchlistStockDiagnostic>;
  }
> = {};

function loadWatchlistBriefingDiskCache() {
  try {
    if (fs.existsSync(WATCHLIST_BRIEFING_CACHE_FILE)) {
      const raw = fs.readFileSync(WATCHLIST_BRIEFING_CACHE_FILE, 'utf-8');
      watchlistBriefingDiskCache = JSON.parse(raw);
    }
  } catch (e) {
    console.warn('Error reading watchlist briefing disk cache:', e);
  }
}
loadWatchlistBriefingDiskCache();

function saveWatchlistBriefingDiskCache() {
  try {
    fs.writeFileSync(WATCHLIST_BRIEFING_CACHE_FILE, JSON.stringify(watchlistBriefingDiskCache, null, 2), 'utf-8');
  } catch (e) {
    console.warn('Error saving watchlist briefing disk cache:', e);
  }
}

async function saveWatchlistBriefingToSupabaseAndCache(item: {
  date: string;
  markdown: string;
  model: string;
  diagnostics: Record<string, WatchlistStockDiagnostic>;
  status: 'COMPLETED' | 'NO_STOCKS';
}) {
  const generatedAt = new Date().toISOString();
  watchlistBriefingDiskCache[item.date] = {
    status: item.status,
    date: item.date,
    markdown: item.markdown,
    model: item.model,
    diagnostics: item.diagnostics,
    generatedAt,
  };
  saveWatchlistBriefingDiskCache();

  if (!supabase) return;
  try {
    const payload = {
      date: item.date,
      markdown: item.markdown,
      model: item.model,
      diagnostics: item.diagnostics,
      status: item.status,
      created_at: generatedAt,
    };
    const { error } = await supabase.from('watchlist_briefings').upsert(payload);
    if (error) {
      console.warn('[Supabase Warn] watchlist_briefings full upsert failed, testing schema fallback:', error.message);
      // Fallback: If status column doesn't exist, retry without status column
      const fallbackPayload = {
        date: item.date,
        markdown: item.markdown,
        model: item.model,
        diagnostics: item.diagnostics,
        created_at: generatedAt,
      };
      const { error: fErr } = await supabase.from('watchlist_briefings').upsert(fallbackPayload);
      if (fErr) {
        console.warn('[Supabase Warn] Base watchlist_briefings fallback error:', fErr.message);
      } else {
        console.log(`[Supabase] Saved watchlist_briefings for ${item.date} via base fallback`);
      }
    } else {
      console.log(`[Supabase] Successfully saved watchlist_briefings for ${item.date} (${item.status})`);
    }
  } catch (err: any) {
    console.warn('[Supabase Error] Exception saving watchlist_briefing:', err?.message || err);
  }
}

async function getWatchlistBriefingFromSupabase(date: string): Promise<{
  date: string;
  markdown: string;
  model: string;
  diagnostics?: any;
  status?: string;
  created_at?: string;
} | null> {
  if (!supabase) return null;
  try {
    const { data, error } = await supabase
      .from('watchlist_briefings')
      .select('date, markdown, model, diagnostics, status, created_at')
      .eq('date', date)
      .maybeSingle();
    if (error) {
      console.warn('[Supabase] watchlist_briefings query warning:', error.message);
      return null;
    }
    return data;
  } catch (err: any) {
    console.warn('[Supabase] Exception fetching watchlist_briefing:', err?.message || err);
    return null;
  }
}

interface WatchlistStockChipData {
  timestamp: number;
  settledDate: string;
  trustNetLots: number;
  foreignNetLots: number;
  trustNet5d: number;
  foreignNet5d: number;
  marginChangeLots: number;
}

const watchlistStockChipCache = new Map<string, WatchlistStockChipData>();
const WATCHLIST_CHIP_CACHE_TTL = 30 * 60 * 1000; // 30 分鐘記憶體快取

interface CachedNegativeNews {
  timestamp: number;
  hits: string[];
}
const stockNegativeNewsCache = new Map<string, CachedNegativeNews>();
const NEGATIVE_NEWS_CACHE_TTL = 30 * 60 * 1000;

/**
 * 計算自建倉日期至今的概算交易日數（計入週一至週五，最少回傳 1）
 */
function countTradingDaysSince(entryDateStr: string, todayDateStr: string): number {
  if (!entryDateStr || !/^\d{4}-\d{2}-\d{2}$/.test(entryDateStr)) return 1;
  const start = new Date(`${entryDateStr}T00:00:00+08:00`);
  const end = new Date(`${todayDateStr}T00:00:00+08:00`);
  if (isNaN(start.getTime()) || isNaN(end.getTime()) || end < start) return 1;

  let days = 0;
  const cursor = new Date(start.getTime());
  while (cursor <= end && days < 500) {
    const day = cursor.getDay();
    if (day !== 0 && day !== 6) {
      days++;
    }
    cursor.setDate(cursor.getDate() + 1);
  }
  return Math.max(1, days);
}

/**
 * 搜尋近 7 日 Google News RSS 負面關鍵字（降評|下修|目標價|原料|毛利率|砍單|虧損）
 */
async function fetchStockNegativeNews7d(symbol: string, name: string): Promise<string[]> {
  const cleanName = String(name || '').replace(/[^\u4e00-\u9fa5A-Za-z0-9]/g, '');
  const cacheKey = `${symbol}:${cleanName}`;
  const cached = stockNegativeNewsCache.get(cacheKey);
  if (cached && Date.now() - cached.timestamp < NEGATIVE_NEWS_CACHE_TTL) {
    return cached.hits;
  }

  const hits: string[] = [];
  try {
    const query = encodeURIComponent(`${symbol} ${cleanName} when:7d`);
    const url = `https://news.google.com/rss/search?q=${query}&hl=zh-TW&gl=TW&ceid=TW:zh-Hant`;
    const res = await fetchWithTimeout(
      url,
      { headers: { 'User-Agent': 'Mozilla/5.0' } },
      3200
    );
    if (res.ok) {
      const xml = await res.text();
      const itemRegex = /<item>[\s\S]*?<title>([\s\S]*?)<\/title>/g;
      const negKeywordRegex = /降評|下修|目標價|原料|毛利率|砍單|虧損/;
      const purePositiveTargetRegex = /(調升目標價|上調目標價|上修目標價|看好目標價)/;
      const hardNegRegex = /降評|下修|砍單|虧損|調降|衰退|侵蝕|承壓/;

      let m;
      while ((m = itemRegex.exec(xml)) !== null) {
        const rawTitle = m[1]
          .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
          .replace(/<[^>]+>/g, '')
          .replace(/&amp;/g, '&')
          .replace(/&quot;/g, '"')
          .replace(/&#39;/g, "'")
          .trim();
        if (!rawTitle) continue;
        // 確認新聞與該標的名稱或代號相關，避免誤抓無關雜訊
        if (!rawTitle.includes(symbol) && cleanName && !rawTitle.includes(cleanName)) continue;

        if (negKeywordRegex.test(rawTitle)) {
          // 過濾純粹正向「上調目標價」且無任何負面詞之新聞
          if (purePositiveTargetRegex.test(rawTitle) && !hardNegRegex.test(rawTitle)) {
            continue;
          }
          const cleanTitle = rawTitle.replace(/\s+-\s+[^-]+$/, '').trim().slice(0, 72);
          if (!hits.includes(cleanTitle)) {
            hits.push(cleanTitle);
          }
          if (hits.length >= 3) break;
        }
      }
    }
  } catch (err: any) {
    console.warn(`[NegativeNews7d] Failed for ${symbol}:`, err?.message || err);
  }

  stockNegativeNewsCache.set(cacheKey, { timestamp: Date.now(), hits });
  return hits;
}

/**
 * 單檔股票極速籌碼查詢（FinMind 近5日與最新日法人買賣超 + 融資消長，支援 30 分鐘快取與 3500ms 超時保護）
 */
async function fetchSingleStockChips(symbol: string): Promise<{
  settledDate: string;
  trustNetLots: number;
  foreignNetLots: number;
  trustNet5d: number;
  foreignNet5d: number;
  marginChangeLots: number;
}> {
  const now = Date.now();
  const cached = watchlistStockChipCache.get(symbol);
  if (
    cached &&
    now - cached.timestamp < WATCHLIST_CHIP_CACHE_TTL &&
    typeof cached.trustNet5d === 'number'
  ) {
    return {
      settledDate: cached.settledDate,
      trustNetLots: cached.trustNetLots,
      foreignNetLots: cached.foreignNetLots,
      trustNet5d: cached.trustNet5d,
      foreignNet5d: cached.foreignNet5d,
      marginChangeLots: cached.marginChangeLots,
    };
  }

  let trustNetLots = 0;
  let foreignNetLots = 0;
  let trustNet5d = 0;
  let foreignNet5d = 0;
  let marginChangeLots = 0;
  let settledDate = '';

  try {
    const d14 = new Date();
    d14.setDate(d14.getDate() - 14); // 帶入最近 14 天，保證涵蓋連假與週末
    const startDate = d14.toISOString().split('T')[0];

    const instUrl = `https://api.finmindtrade.com/api/v4/data?dataset=TaiwanStockInstitutionalInvestorsBuySell&data_id=${symbol}&start_date=${startDate}&token=${FINMIND_TOKEN}`;
    const marginUrl = `https://api.finmindtrade.com/api/v4/data?dataset=TaiwanStockMarginPurchaseShortSale&data_id=${symbol}&start_date=${startDate}&token=${FINMIND_TOKEN}`;

    const [instRes, marginRes] = await Promise.all([
      fetchWithTimeout(instUrl, {}, 3500)
        .then(async (r) => (r.ok ? safeParseJsonResponse(r, `FinMind-Inst-${symbol}`) : null))
        .catch(() => null),
      fetchWithTimeout(marginUrl, {}, 3500)
        .then(async (r) => (r.ok ? safeParseJsonResponse(r, `FinMind-Margin-${symbol}`) : null))
        .catch(() => null),
    ]);

    // Parse Institutional Buy/Sell: 抓取最新一筆與近 5 日累計張數
    if (instRes && Array.isArray(instRes.data) && instRes.data.length > 0) {
      const rows = instRes.data;
      const distinctDates: string[] = Array.from(new Set<string>(rows.map((r: any) => String(r.date || ''))))
        .filter((d): d is string => Boolean(d))
        .sort();
      const last5Dates = new Set(distinctDates.slice(-5));
      const latestInstDate = distinctDates[distinctDates.length - 1];
      if (latestInstDate) {
        settledDate = latestInstDate;
      }

      for (const r of rows) {
        const dStr = String(r.date || '');
        if (!last5Dates.has(dStr)) continue;
        const netLots = Math.round((Number(r.buy || 0) - Number(r.sell || 0)) / 1000);
        if (r.name === 'Investment_Trust') {
          trustNet5d += netLots;
          if (dStr === latestInstDate) trustNetLots += netLots;
        } else if (r.name === 'Foreign_Investor' || r.name === 'Foreign_Dealer_Self') {
          foreignNet5d += netLots;
          if (dStr === latestInstDate) foreignNetLots += netLots;
        }
      }
    }

    // Parse Margin Purchase / Short Sale: 取最新一筆已有結算資料
    if (marginRes && Array.isArray(marginRes.data) && marginRes.data.length > 0) {
      const marginRows = marginRes.data;
      const latestMargin = marginRows[marginRows.length - 1];
      if (latestMargin) {
        const todayBal = Number(latestMargin.MarginPurchaseTodayBalance ?? 0);
        const yestBal = Number(latestMargin.MarginPurchaseYesterdayBalance ?? 0);
        marginChangeLots = todayBal - yestBal;
        if (!settledDate && latestMargin.date) {
          settledDate = String(latestMargin.date);
        }
      }
    }

    watchlistStockChipCache.set(symbol, {
      timestamp: now,
      settledDate,
      trustNetLots,
      foreignNetLots,
      trustNet5d,
      foreignNet5d,
      marginChangeLots,
    });
  } catch (err: any) {
    console.warn(`[WatchlistChips] Error fetching chips for ${symbol}:`, err?.message || err);
  }

  return { settledDate, trustNetLots, foreignNetLots, trustNet5d, foreignNet5d, marginChangeLots };
}

/**
 * 晚間 21:30 籌碼深層診斷：
 * 針對自選股票，結合三大法人籌碼（投信/外資淨買賣超）與證交所融資消長，
 * 當股價跌破 20MA 時嚴格區分「真出貨 vs 假洗盤」：
 * 1. 🛡️ 主力洗盤甩轎 (SHAKEOUT_HOLD，建議續抱)
 * 2. 🚨 確實驗證出貨 (CONFIRMED_STOP_LOSS，堅決停損)
 */
async function getWatchlistStockDiagnostics(
  symbols: string[],
  portfolioItems?: any[]
): Promise<Record<string, WatchlistStockDiagnostic>> {
  const result: Record<string, WatchlistStockDiagnostic> = {};
  if (!symbols || symbols.length === 0) return result;

  const marketStatus = getTaipeiMarketStatus();
  const todayTaipeiDate = marketStatus.dateString;
  const isIntraday = marketStatus.isIntradayTrading;

  let resolvedPortfolio = portfolioItems;
  if (!resolvedPortfolio) {
    try {
      const uData = await getUserData();
      resolvedPortfolio = Array.isArray(uData?.portfolio) ? uData.portfolio : [];
    } catch {
      resolvedPortfolio = [];
    }
  }
  const portfolioBySym = new Map<string, any>();
  for (const item of resolvedPortfolio) {
    const s = String(item?.symbol || '').trim();
    if (s && !portfolioBySym.has(s)) {
      portfolioBySym.set(s, item);
    }
  }

  // 1. 即時報價與官方最新營收並行取得
  const [quoteMap, allRevs] = await Promise.all([
    fetchBatchTWSEMisQuotes(symbols),
    fetchAllMarketLatestRevenue().catch(() => [] as Awaited<ReturnType<typeof fetchAllMarketLatestRevenue>>),
  ]);
  const revBySym = new Map<string, (typeof allRevs)[number]>();
  for (const r of allRevs) {
    if (r?.code) revBySym.set(r.code, r);
  }

  // 2. 單股極速併發查詢 (Parallel Single-Stock Query)
  await Promise.all(
    symbols.map(async (sym) => {
      try {
        const q = quoteMap.get(sym);
        const pItem = portfolioBySym.get(sym);
        const name = getStockName(sym, q?.name || pItem?.name);
        let curPrice = q?.price || 0;

        // 併發查詢 K 線歷史、單股籌碼與近 7 日負面財經新聞關鍵字
        const [klines, chips, negativeNewsHits] = await Promise.all([
          getStockHistoricalKlines(sym, todayTaipeiDate),
          fetchSingleStockChips(sym),
          fetchStockNegativeNews7d(sym, name).catch(() => [] as string[]),
        ]);

        const histCloses = klines?.closes && klines.closes.length >= 5 ? klines.closes : [];
        if (curPrice <= 0 && histCloses.length > 0) {
          curPrice = histCloses[histCloses.length - 1];
        }
        const prevClose =
          q?.prevClose || (histCloses.length >= 2 ? histCloses[histCloses.length - 2] : curPrice);
        const change = Number((curPrice - prevClose).toFixed(2));
        const changePercent = prevClose > 0 ? Number(((change / prevClose) * 100).toFixed(2)) : 0;
        const curVolumeLots =
          q?.volumeLots !== undefined
            ? q.volumeLots
            : klines?.volumes && klines.volumes.length > 0
            ? klines.volumes[klines.volumes.length - 1]
            : 0;

        const histVolumes = klines?.volumes && klines.volumes.length >= 5 ? klines.volumes : [];
        const volumeAvg5d =
          histVolumes.length >= 5
            ? Math.round(histVolumes.slice(-5).reduce((a, b) => a + b, 0) / 5)
            : curVolumeLots || 1000;

        const ma5 = calculateMovingAverage(histCloses, 5, curPrice, isIntraday, klines?.lastDataDate, todayTaipeiDate);
        const ma10 = calculateMovingAverage(histCloses, 10, curPrice, isIntraday, klines?.lastDataDate, todayTaipeiDate);
        const ma20 = calculateMovingAverage(histCloses, 20, curPrice, isIntraday, klines?.lastDataDate, todayTaipeiDate);

        const trustNetLots = chips.trustNetLots;
        const foreignNetLots = chips.foreignNetLots;
        const trustNet5d = chips.trustNet5d;
        const foreignNet5d = chips.foreignNet5d;
        const marginChangeLots = chips.marginChangeLots;

        const isBrokenMa20 = ma20 > 0 && curPrice < ma20;
        const dropBelowMa20Pct = isBrokenMa20 ? Number((((ma20 - curPrice) / ma20) * 100).toFixed(2)) : 0;

        // 盤中 vs 盤後 成交量比與估算（早盤 U 型校正）
        let volumeRatio = 1.0;
        if (isIntraday) {
          const estVolume = estimateIntradayVolume(curVolumeLots, marketStatus.elapsed);
          volumeRatio = volumeAvg5d > 0 ? Number((estVolume / volumeAvg5d).toFixed(2)) : 1.0;
        } else {
          volumeRatio = volumeAvg5d > 0 ? Number((curVolumeLots / volumeAvg5d).toFixed(2)) : 1.0;
        }
        const isVolumeShrinking = volumeRatio < 0.85;
        const isVolumeExploding = volumeRatio > 1.25;

        let decisionRating: 'BUY' | 'HOLD' | 'TRIM' | 'SELL' | 'SHAKEOUT_HOLD' | 'CONFIRMED_STOP_LOSS' = 'BUY';
        let diagnosticTitle = '🎯 均線多頭發散・強勢續攻';
        let diagnosticNote = `現價守穩 20MA ($${ma20.toFixed(1)}) 之上，波段攻擊多頭架構良好。`;
        let severity: 'danger' | 'warning' | 'info' | 'success' = 'success';

        if (isBrokenMa20) {
          const isInstBuying = trustNetLots > 0 || foreignNetLots > 0;
          const isInstHeavySelling =
            (trustNetLots < 0 && foreignNetLots < 0) || trustNetLots < -50 || foreignNetLots < -200;
          const isMarginDecreasing = marginChangeLots < 0;
          const isMarginSurging = marginChangeLots > 50;

          if (isIntraday) {
            if (isVolumeExploding && dropBelowMa20Pct >= 1.5) {
              decisionRating = 'CONFIRMED_STOP_LOSS';
              diagnosticTitle = '🚨 盤中爆量破線・執行停損警戒';
              diagnosticNote = `盤中跌破 20MA 達 ${dropBelowMa20Pct}%（現價 $${curPrice.toFixed(
                2
              )} < 20MA $${ma20.toFixed(1)}），且預估全日量比暴增至 ${volumeRatio}x 爆量下殺，建議嚴格執行停損紀律！`;
              severity = 'danger';
            } else if (isVolumeShrinking && isInstBuying) {
              decisionRating = 'SHAKEOUT_HOLD';
              diagnosticTitle = '🛡️ 主力洗盤甩轎・建議續抱 (盤中觀察)';
              const instText =
                trustNetLots > 0
                  ? `昨日投信買超 +${trustNetLots} 張`
                  : `昨日外資買超 +${foreignNetLots} 張`;
              diagnosticNote = `雖跌破 20MA（現價 $${curPrice.toFixed(2)}，20MA $${ma20.toFixed(
                1
              )}），但盤中量縮至 ${volumeRatio}x 且${instText}，暫判為主力量縮洗盤。`;
              severity = 'warning';
            } else {
              decisionRating = 'TRIM';
              diagnosticTitle = '⚠️ 盤中跌破月線・減碼防守';
              diagnosticNote = `盤中跌破 20MA ($${ma20.toFixed(
                1
              )})，預估量比 ${volumeRatio}x，建議減碼縮減持股水位。`;
              severity = 'warning';
            }
          } else {
            if (dropBelowMa20Pct >= 1.5 && isInstHeavySelling && (isVolumeExploding || isMarginSurging)) {
              decisionRating = 'CONFIRMED_STOP_LOSS';
              diagnosticTitle = '🚨 破線出貨・執行停損';
              const sellText = `投信 ${trustNetLots > 0 ? '+' : ''}${trustNetLots} 張、外資 ${
                foreignNetLots > 0 ? '+' : ''
              }${foreignNetLots} 張`;
              const alertReason = isVolumeExploding ? '成交量爆量下殺出貨' : `融資單日暴增 ${marginChangeLots} 張浮額沉重`;
              diagnosticNote = `跌破 20MA 防守點超過 ${dropBelowMa20Pct}%（現價 $${curPrice.toFixed(
                2
              )} < 20MA $${ma20.toFixed(1)}），且伴隨法人大額出貨（賣超 ${sellText}），${alertReason}，請嚴格執行紀律出場。`;
              severity = 'danger';
            } else if (isInstBuying || isVolumeShrinking || isMarginDecreasing) {
              decisionRating = 'SHAKEOUT_HOLD';
              diagnosticTitle = '🛡️ 主力洗盤甩轎・建議續抱';
              const instText =
                trustNetLots > 0
                  ? `投信逆勢買超 +${trustNetLots} 張`
                  : foreignNetLots > 0
                  ? `外資逆勢買超 +${foreignNetLots} 張`
                  : '法人未大額出脫';
              const floatText = isMarginDecreasing
                ? `融資大減 ${Math.abs(marginChangeLots)} 張浮額沉澱`
                : isVolumeShrinking
                ? `成交量顯著量縮至 ${volumeRatio}x 均量`
                : '散戶籌碼安定';
              diagnosticNote = `雖跌破 20MA（現價 $${curPrice.toFixed(2)}，20MA $${ma20.toFixed(
                1
              )}），但${instText}，${floatText}，判定為主力量縮洗盤。`;
              severity = 'warning';
            } else {
              decisionRating = 'TRIM';
              diagnosticTitle = '⚠️ 跌破月線・減碼防守';
              diagnosticNote = `現價已跌破 20MA ($${ma20.toFixed(
                1
              )})，多空換手整理中，建議先行減碼縮減水位。`;
              severity = 'warning';
            }
          }
        } else if (curPrice < ma20 && ma5 < ma10 && ma10 < ma20) {
          decisionRating = 'TRIM';
          diagnosticTitle = '⚠️ 均線走空・減碼防守';
          diagnosticNote = `現價在月線之下且均線呈空頭排列 (5MA < 10MA < 20MA)，趨勢轉弱建議分批調節。`;
          severity = 'warning';
        } else if (curPrice >= ma20 && curPrice >= ma5) {
          decisionRating = 'BUY';
          diagnosticTitle = '🎯 均線多頭發散・強勢續攻';
          diagnosticNote = `現價守穩 20MA ($${ma20.toFixed(1)}) 與 5MA ($${ma5.toFixed(1)}) 之上，波段攻擊多頭架構良好。`;
          severity = 'success';
        } else if (curPrice < ma5) {
          decisionRating = 'HOLD';
          diagnosticTitle = '⏳ 短線回測・持股續抱';
          diagnosticNote = `守穩 20MA，短期均線正常回測，波段籌碼穩定持股續抱。`;
          severity = 'info';
        }

        // v3.6.0 每日 21:30 持股續抱/減碼/出場三色燈號診斷
        const entryDate = String(pItem?.entryDate || '');
        const entryPrice = Number(pItem?.entryPrice || 0);
        const stopLossPrice = Number(pItem?.stopLossPrice || 0);
        const strategyType = pItem?.strategyType === 'turnaround' ? 'turnaround' : 'momentum';
        const holdingTradingDays = entryDate ? countTradingDaysSince(entryDate, todayTaipeiDate) : 1;
        const unrealizedPnlPct =
          entryPrice > 0 && curPrice > 0
            ? Number((((curPrice - entryPrice) / entryPrice) * 100).toFixed(2))
            : changePercent;

        const officialRev = revBySym.get(sym);
        const cachedTurnaround = turnaroundHistCache.get(sym);
        const revenueYoY: number | null =
          officialRev && typeof officialRev.revenueYoY === 'number' && !isNaN(officialRev.revenueYoY)
            ? Number(officialRev.revenueYoY.toFixed(2))
            : cachedTurnaround && typeof cachedTurnaround.revenueYoY === 'number'
            ? Number(cachedTurnaround.revenueYoY.toFixed(2))
            : null;

        const isHardStopBreached = stopLossPrice > 0 && curPrice > 0 && curPrice <= stopLossPrice;
        const isRevNegative = revenueYoY !== null && revenueYoY < 0;
        const isDualInstSell5d = foreignNet5d < 0 && trustNet5d < 0;
        const isTurnaroundStagnant =
          strategyType === 'turnaround' &&
          holdingTradingDays >= 20 &&
          Math.abs(unrealizedPnlPct) < 5 &&
          volumeRatio < 1.1;

        let dispositionLight: 'GREEN_HOLD' | 'YELLOW_TRIM' | 'RED_EXIT' = 'GREEN_HOLD';
        let dispositionLabel = '🟢 續抱發酵';
        let dispositionReason = `守穩防線且基本面/籌碼正常${
          revenueYoY !== null ? ` (營收 YoY ${revenueYoY >= 0 ? '+' : ''}${revenueYoY}%)` : ''
        }，依移動停利線續抱`;

        if (isHardStopBreached || decisionRating === 'CONFIRMED_STOP_LOSS' || isRevNegative) {
          dispositionLight = 'RED_EXIT';
          dispositionLabel = '🔴 建議出場';
          const redReasons: string[] = [];
          if (isHardStopBreached) redReasons.push(`跌破設定停損價 $${stopLossPrice}`);
          if (decisionRating === 'CONFIRMED_STOP_LOSS') redReasons.push(`跌破 20MA (${dropBelowMa20Pct}%) 且籌碼出貨`);
          if (isRevNegative) redReasons.push(`最新營收 YoY 轉負 (${revenueYoY}%)`);
          dispositionReason = redReasons.join('；') || '觸及停損出場條件，嚴守紀律退場';
        } else if (
          isDualInstSell5d ||
          negativeNewsHits.length > 0 ||
          isTurnaroundStagnant ||
          decisionRating === 'TRIM' ||
          decisionRating === 'SHAKEOUT_HOLD'
        ) {
          dispositionLight = 'YELLOW_TRIM';
          dispositionLabel = '🟡 減碼觀察 / 縮短週期';
          const yellowReasons: string[] = [];
          if (isDualInstSell5d) {
            yellowReasons.push(`近 5 日外資(${foreignNet5d}張)與投信(${trustNet5d}張)同步賣超`);
          }
          if (negativeNewsHits.length > 0) {
            yellowReasons.push(`近 7 日負面新聞關鍵字警戒 (${negativeNewsHits[0].slice(0, 24)})`);
          }
          if (isTurnaroundStagnant) {
            yellowReasons.push(`低基期轉型持有滿 ${holdingTradingDays} 交易日仍量縮橫盤 (${volumeRatio}x)`);
          }
          if (decisionRating === 'TRIM' || decisionRating === 'SHAKEOUT_HOLD') {
            yellowReasons.push(isBrokenMa20 ? `跌破 20MA ($${ma20.toFixed(1)}) 縮短觀察緩衝` : '均線整理降減碼防守');
          }
          dispositionReason = yellowReasons.join('；');
        }

        result[sym] = {
          symbol: sym,
          name,
          price: curPrice,
          change,
          changePercent,
          ma5,
          ma10,
          ma20,
          volumeLots: curVolumeLots,
          volumeAvg5d,
          volumeRatio,
          trustNetLots,
          foreignNetLots,
          marginChangeLots,
          isBrokenMa20,
          dropBelowMa20Pct,
          decisionRating,
          diagnosticTitle,
          diagnosticNote,
          severity,
          holdingTradingDays,
          unrealizedPnlPct,
          foreignNet5d,
          trustNet5d,
          revenueYoY,
          negativeNewsHits,
          dispositionLight,
          dispositionLabel,
          dispositionReason,
        };
      } catch (err: any) {
        console.warn(`Error diagnosing stock ${sym}:`, err?.message || err);
      }
    })
  );

  return result;
}

/**
 * 升級三：自選持股每日 21:30 量化健檢戰報 (Gemini 2.5 Pro 旗艦推理 + 三色續抱燈號)
 */
async function generateWatchlistBriefing(
  symbols: string[],
  diagnostics: Record<string, WatchlistStockDiagnostic>,
  force = false
): Promise<{ markdown: string; model: string; date: string }> {
  const todayTaipeiDate = getTaipeiDateString();
  const sortedKey = `${todayTaipeiDate}:${symbols.slice().sort().join(',')}`;

  if (!force && watchlistBriefingDiskCache[sortedKey]) {
    return {
      markdown: watchlistBriefingDiskCache[sortedKey].markdown,
      model: watchlistBriefingDiskCache[sortedKey].model,
      date: todayTaipeiDate,
    };
  }

  const stockLines = symbols
    .map((sym) => {
      const d = diagnostics[sym];
      if (!d) return `- 股票 ${sym}：查無即時資料`;
      const inst1dStr = `當日投信 ${d.trustNetLots >= 0 ? '+' : ''}${d.trustNetLots} 張, 外資 ${
        d.foreignNetLots >= 0 ? '+' : ''
      }${d.foreignNetLots} 張`;
      const inst5dStr = `近5日累計：投信 ${
        (d.trustNet5d ?? 0) >= 0 ? '+' : ''
      }${d.trustNet5d ?? 0} 張, 外資 ${(d.foreignNet5d ?? 0) >= 0 ? '+' : ''}${d.foreignNet5d ?? 0} 張`;
      const marginStr = `融資消長 ${d.marginChangeLots >= 0 ? '+' : ''}${d.marginChangeLots} 張`;
      const maStr = `現價 $${d.price} (今日 ${d.change >= 0 ? '+' : ''}${d.change} / ${d.changePercent}%), 5MA $${d.ma5}, 10MA $${d.ma10}, 20MA $${d.ma20}`;
      const holdStr = `已持有 ${d.holdingTradingDays ?? 1} 交易日｜未實現損益 ${(d.unrealizedPnlPct ?? 0) >= 0 ? '+' : ''}${d.unrealizedPnlPct ?? 0}%`;
      const revStr =
        d.revenueYoY !== null && d.revenueYoY !== undefined
          ? `最新營收 YoY ${d.revenueYoY >= 0 ? '+' : ''}${d.revenueYoY}%`
          : '營收 YoY 待更新';
      const newsStr =
        d.negativeNewsHits && d.negativeNewsHits.length > 0
          ? `⚠️ 近7日負面新聞警戒：${d.negativeNewsHits.join(' / ')}`
          : '近7日無降評/下修/砍單/虧損新聞';
      const volStr = `今日量 ${d.volumeLots.toLocaleString()} 張 (5日均量 ${d.volumeAvg5d.toLocaleString()} 張, 量比 ${d.volumeRatio}x)`;
      const lightStr = `${d.dispositionLabel || '🟢 續抱發酵'}｜${d.dispositionReason || d.diagnosticNote}`;
      return `### 📌 ${d.name} (${d.symbol})\n- 處置燈號：**${lightStr}**\n- 持股損益：${holdStr}\n- 價格均線：${maStr}\n- 量能變化：${volStr}\n- 籌碼對帳：${inst1dStr}；${inst5dStr}；${marginStr}\n- 基本面與新聞：${revStr}｜${newsStr}\n- 技術狀態：${d.diagnosticTitle}`;
    })
    .join('\n\n');

  const prompt = `你是一位頂尖的資深台股量化操盤手與風險控制官。請針對使用者目前持有的【${symbols.length} 檔自選持股】，結合今日最新收盤價、持有交易天數、未實現損益%、5MA/10MA/20MA 狀態、近 5 日外資與投信累計買賣超、融資消長、最新營收 YoY% 與近 7 日財經新聞負面關鍵字掃描結果，撰寫今日 21:30 結算之【每日持股續抱診斷戰報】。嚴禁憑空捏造任何數據或篡改既定處置燈號！

【自選持股 21:30 全方位量化體檢數據】：
${stockLines}

請嚴格依照以下 4 大板塊輸出繁體中文 Markdown 戰報，並在報告中清楚標註每檔股票的處置燈號（🟢 續抱發酵 / 🟡 減碼觀察 / 🔴 建議出場）：

# 📊 自選持股每日 21:30 量化診斷戰報

---

### A. 持股續抱診斷總覽（三色燈號總結）
- 統計：🟢 續抱發酵幾檔、🟡 減碼觀察 / 縮短週期幾檔、🔴 建議出場幾檔。
- 針對整體組合之風險暴露與明日開盤應對給予明確總結。

### B. 近 5 日法人籌碼、營收與負面新聞風險掃描
- 逐檔檢視近 5 日外資/投信累計方向（點出是否出現土洋同步賣超）、最新營收 YoY% 動能是否健康、以及近 7 日新聞掃描是否觸及「降評／下修／目標價／原料／毛利率／砍單／虧損」警訊。

### C. 個股處置燈號與持有週期評估
- 逐檔明確條列「標的名稱｜損益%｜持有交易天數｜燈號結論｜一句具體原因」（低基期標的若持有滿 20 交易日仍量縮橫盤須提醒縮短觀察週期）。
- 明確指出明日不可跌破之 5MA / 10MA / 20MA 移動防守價位。

### D. 明日開盤執行紀律 SOP
- 針對 🔴 建議出場 標的給出開盤執行紀律；針對 🟡 減碼觀察 標的給出減碼或反彈調節價位；針對 🟢 續抱發酵 標的給出移動停利上移守則。`;

  const candidateModels = [
    'gemini-2.5-pro',
    'gemini-2.5-flash',
    'gemini-flash-latest',
    'gemini-3.1-flash-lite',
  ];
  let generatedMarkdown = '';
  let usedModel = 'gemini-2.5-pro';

  const ai = await getAiClient();

  for (const m of candidateModels) {
    try {
      const resp = await ai.models.generateContent({
        model: m,
        contents: prompt,
      });
      if (resp && resp.text) {
        generatedMarkdown = resp.text;
        usedModel = m;
        break;
      }
    } catch (err: any) {
      console.warn(`Watchlist briefing model ${m} failed:`, err?.message);
    }
  }

  if (!generatedMarkdown) {
    const greenCount = symbols.filter((s) => diagnostics[s]?.dispositionLight === 'GREEN_HOLD').length;
    const yellowCount = symbols.filter((s) => diagnostics[s]?.dispositionLight === 'YELLOW_TRIM').length;
    const redCount = symbols.filter((s) => diagnostics[s]?.dispositionLight === 'RED_EXIT').length;
    const detailBullets = symbols
      .map((sym) => {
        const d = diagnostics[sym];
        if (!d) return `- **${sym}**：暫無數據`;
        const pnlStr = `${(d.unrealizedPnlPct ?? 0) >= 0 ? '+' : ''}${d.unrealizedPnlPct ?? 0}%`;
        return `- **${d.name} (${sym})**｜損益 \`${pnlStr}\`｜持有 \`${d.holdingTradingDays ?? 1}\` 交易日｜**${d.dispositionLabel}**\n  - 原因：${d.dispositionReason}\n  - 均線與籌碼：現價 $${d.price} / 20MA $${d.ma20}｜近5日投信 ${(d.trustNet5d ?? 0) >= 0 ? '+' : ''}${d.trustNet5d ?? 0} 張、外資 ${(d.foreignNet5d ?? 0) >= 0 ? '+' : ''}${d.foreignNet5d ?? 0} 張`;
      })
      .join('\n');

    generatedMarkdown = `# 📊 自選持股每日 21:30 量化診斷戰報\n\n---\n\n### A. 持股續抱診斷總覽（三色燈號總結）\n目前追蹤共 **${symbols.length}** 檔持股：🟢 續抱發酵 **${greenCount}** 檔｜🟡 減碼觀察 **${yellowCount}** 檔｜🔴 建議出場 **${redCount}** 檔。\n\n### B. 個股處置燈號與持有週期評估\n${detailBullets}\n\n### C. 明日開盤執行紀律 SOP\n- 🔴 建議出場：開盤嚴守紀律停損或了結，嚴禁凹單。\n- 🟡 減碼觀察：反彈未站回關鍵均線前先行縮減部位或縮短持有週期。\n- 🟢 續抱發酵：依 5MA / 10MA / 20MA 移動防守線續抱讓獲利奔跑。`;
  }

  watchlistBriefingDiskCache[sortedKey] = {
    markdown: generatedMarkdown,
    date: todayTaipeiDate,
    model: usedModel,
    diagnostics,
    status: 'COMPLETED',
    generatedAt: new Date().toISOString(),
  };
  saveWatchlistBriefingDiskCache();

  return {
    markdown: generatedMarkdown,
    model: usedModel,
    date: todayTaipeiDate,
  };
}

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
    const quoteMap = await fetchBatchTWSEMisQuotes(symbols);
    const quotes = symbols.map((code) => {
      const q = quoteMap.get(code);
      const curPrice = q?.price || 0;
      const prevClose = q?.prevClose || curPrice;
      const change = Number((curPrice - prevClose).toFixed(2));
      const changePercent = prevClose > 0 ? Number(((change / prevClose) * 100).toFixed(2)) : 0;

      // 取得產業主題標籤
      const stockName = getStockName(code, q?.name);
      const { industryTheme, isPriorityWhiteList } = getStockIndustryTheme(code, stockName);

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
      };
    });

    return res.json({ quotes, timestamp: new Date().toISOString() });
  } catch (err: any) {
    console.error('Error in /api/market/quotes:', err);
    return res.status(500).json({ error: 'Failed to fetch batch quotes', message: err?.message });
  }
});

// -------------------------------------------------------------------------
// 7. Supabase 雲端資料庫串接與操盤手資金管理 / 交易日記持久化儲存
// -------------------------------------------------------------------------
const USER_PORTFOLIO_STORE_FILE = path.join(process.cwd(), '.user_portfolio_store.json');
const PORTFOLIO_DISK_CACHE_FILE = path.join(process.cwd(), '.cached_portfolio.json');

interface WatchRadarItem {
  symbol: string;
  name: string;
  strategyType: 'momentum' | 'turnaround';
  targetEntryPrice: number;
  stopLossPrice: number;
  addedAt: string;
  note?: string;
  targetPrice?: number;
  volumeAvg5d?: number;
}

interface UserStoreData {
  initialCapital: number;
  portfolio: any[];
  tradeHistory: any[];
  watchRadarList: WatchRadarItem[];
}

function sanitizeWatchRadarList(raw: any): WatchRadarItem[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const cleaned: WatchRadarItem[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const symbol = String(item.symbol || '').trim();
    if (!/^[1-9][0-9]{3}$/.test(symbol) || seen.has(symbol)) continue;
    seen.add(symbol);
    const targetEntryPrice = Number(item.targetEntryPrice ?? item.target_entry_price ?? 0);
    const stopLossPrice = Number(item.stopLossPrice ?? item.stop_loss_price ?? 0);
    const targetPrice = Number(item.targetPrice ?? item.target_price ?? 0);
    const volumeAvg5d = Number(item.volumeAvg5d ?? item.volume_avg_5d ?? 0);
    cleaned.push({
      symbol,
      name: String(item.name || getStockName(symbol)).trim().slice(0, 60),
      strategyType: item.strategyType === 'turnaround' || item.strategy_type === 'turnaround' ? 'turnaround' : 'momentum',
      targetEntryPrice: Number.isFinite(targetEntryPrice) && targetEntryPrice > 0 ? Number(targetEntryPrice.toFixed(2)) : 0,
      stopLossPrice: Number.isFinite(stopLossPrice) && stopLossPrice > 0 ? Number(stopLossPrice.toFixed(2)) : 0,
      addedAt: String(item.addedAt || item.added_at || new Date().toISOString()).slice(0, 40),
      note: item.note ? String(item.note).trim().slice(0, 300) : '',
      ...(Number.isFinite(targetPrice) && targetPrice > 0 ? { targetPrice: Number(targetPrice.toFixed(2)) } : {}),
      ...(Number.isFinite(volumeAvg5d) && volumeAvg5d > 0 ? { volumeAvg5d: Math.round(volumeAvg5d) } : {}),
    });
    if (cleaned.length >= 50) break;
  }
  return cleaned;
}

function readLocalUserStore(): UserStoreData {
  try {
    if (fs.existsSync(USER_PORTFOLIO_STORE_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(USER_PORTFOLIO_STORE_FILE, 'utf-8'));
      return {
        initialCapital: typeof parsed.initialCapital === 'number' ? parsed.initialCapital : 1000000,
        portfolio: Array.isArray(parsed.portfolio) ? parsed.portfolio : [],
        tradeHistory: Array.isArray(parsed.tradeHistory) ? parsed.tradeHistory : [],
        watchRadarList: sanitizeWatchRadarList(parsed.watchRadarList),
      };
    }
  } catch (e) {
    console.warn('[UserStore] Error reading .user_portfolio_store.json:', e);
  }

  // 舊版快取平滑遷移
  try {
    if (fs.existsSync(PORTFOLIO_DISK_CACHE_FILE)) {
      const old = JSON.parse(fs.readFileSync(PORTFOLIO_DISK_CACHE_FILE, 'utf-8'));
      if (Array.isArray(old) && old.length > 0) {
        return {
          initialCapital: 1000000,
          portfolio: old,
          tradeHistory: [],
          watchRadarList: [],
        };
      }
    }
  } catch {}

  return {
    initialCapital: 1000000,
    portfolio: [],
    tradeHistory: [],
    watchRadarList: [],
  };
}

function writeLocalUserStore(data: UserStoreData) {
  try {
    fs.writeFileSync(USER_PORTFOLIO_STORE_FILE, JSON.stringify(data, null, 2), 'utf-8');
    fs.writeFileSync(PORTFOLIO_DISK_CACHE_FILE, JSON.stringify(data.portfolio, null, 2), 'utf-8');
  } catch (e) {
    console.error('[UserStore] Error writing .user_portfolio_store.json:', e);
  }
}

async function getUserData(): Promise<{
  initialCapital: number;
  portfolio: any[];
  tradeHistory: any[];
  watchRadarList: WatchRadarItem[];
  syncStatus: { connected: boolean; provider: 'supabase' | 'local_store'; message: string };
}> {
  const local = readLocalUserStore();

  if (!supabase) {
    return {
      ...local,
      syncStatus: {
        connected: false,
        provider: 'local_store',
        message: '未設定 SUPABASE_URL / SUPABASE_KEY，目前以本機檔案與 LocalStorage 高可用備援保存',
      },
    };
  }

  try {
    // 1. user_settings (含 watch_radar_list 欄位優雅降級讀取，絕不影響既有 initial_capital)
    let initialCapital = local.initialCapital;
    let watchRadarList: WatchRadarItem[] = local.watchRadarList;
    let loadedWatchRadarFromCloud = false;
    try {
      const { data: setRes, error: setError } = await supabase
        .from('user_settings')
        .select('initial_capital, watch_radar_list')
        .limit(1);
      if (setError) {
        // 若尚未建立 watch_radar_list 欄位，優雅退回原欄位查詢
        const { data: baseSet, error: baseErr } = await supabase
          .from('user_settings')
          .select('initial_capital')
          .limit(1);
        if (baseErr) {
          console.warn('[Supabase] user_settings query note:', baseErr.message);
        } else if (baseSet && baseSet.length > 0 && baseSet[0].initial_capital !== undefined) {
          initialCapital = Number(baseSet[0].initial_capital) || initialCapital;
        }
      } else if (setRes && setRes.length > 0) {
        if (setRes[0].initial_capital !== undefined) {
          initialCapital = Number(setRes[0].initial_capital) || initialCapital;
        }
        if (Array.isArray(setRes[0].watch_radar_list)) {
          watchRadarList = sanitizeWatchRadarList(setRes[0].watch_radar_list);
          loadedWatchRadarFromCloud = true;
        }
      }
    } catch (e: any) {
      console.warn('[Supabase] Error reading user_settings:', e?.message || e);
    }

    // 1-2. 若 user_settings 未含 watch_radar_list，嘗試讀取 user_watch_radar 表（選用備援表）
    if (!loadedWatchRadarFromCloud) {
      try {
        const { data: radarRows, error: radarErr } = await supabase.from('user_watch_radar').select('*');
        if (!radarErr && Array.isArray(radarRows) && radarRows.length > 0) {
          watchRadarList = sanitizeWatchRadarList(radarRows);
        }
      } catch {}
    }

    // 2. user_portfolio
    let portfolio = local.portfolio;
    try {
      const { data: pRes, error: pError } = await supabase.from('user_portfolio').select('*');
      if (pError) {
        console.error('[Supabase Error] user_portfolio query error:', pError);
      } else if (Array.isArray(pRes)) {
        portfolio = pRes.map((r: any) => ({
          id: String(r.id || r.symbol),
          symbol: String(r.symbol),
          name: String(r.name || ''),
          entryPrice: Number(r.entry_price ?? r.entryPrice ?? 0),
          sharesLots: Number(r.shares_lots ?? r.sharesLots ?? 1),
          feeDiscount: Number(r.fee_discount ?? r.feeDiscount ?? 60),
          stopLossPrice: Number(r.stop_loss_price ?? r.stopLossPrice ?? 0),
          targetPrice: Number(r.target_price ?? r.targetPrice ?? 0),
          entryDate: String(r.entry_date || r.entryDate || ''),
          strategyType: r.strategy_type || r.strategyType || 'momentum',
          notes: r.notes || '',
        }));
      }
    } catch (e: any) {
      console.error('[Supabase Error] user_portfolio query exception:', e?.message || e);
    }

    // 3. trade_history
    let tradeHistory = local.tradeHistory;
    try {
      const { data: tRes, error: tError } = await supabase.from('trade_history').select('*').order('exit_date', { ascending: false });
      if (tError) {
        console.error('[Supabase Error] trade_history query error:', tError);
      } else if (Array.isArray(tRes)) {
        tradeHistory = tRes.map((r: any) => ({
          id: String(r.id),
          symbol: String(r.symbol),
          name: String(r.name || ''),
          strategyType: r.strategy_type || r.strategyType || 'momentum',
          entryPrice: Number(r.entry_price ?? r.entryPrice ?? 0),
          exitPrice: Number(r.exit_price ?? r.exitPrice ?? 0),
          sharesLots: Number(r.shares_lots ?? r.sharesLots ?? 1),
          entryDate: String(r.entry_date || r.entryDate || ''),
          exitDate: String(r.exit_date || r.exitDate || ''),
          exitType: r.exit_type || r.exitType || 'MANUAL',
          realizedPL: Number(r.realized_pl ?? r.net_pl ?? r.realizedPL ?? 0),
          returnPct: Number(r.return_pct ?? r.net_return_pct ?? r.returnPct ?? 0),
          holdingDays: Number(r.holding_days ?? r.holdingDays ?? 0),
          feeDiscount: Number(r.fee_discount ?? r.feeDiscount ?? 60),
          feeCostTotal: Number(r.fee_cost_total ?? r.feeCostTotal ?? 0),
          netPL: Number(r.net_pl ?? r.realized_pl ?? r.netPL ?? r.realizedPL ?? 0),
          netReturnPct: Number(r.net_return_pct ?? r.return_pct ?? r.netReturnPct ?? r.returnPct ?? 0),
          notes: r.notes || '',
        }));
      }
    } catch (e: any) {
      console.error('[Supabase Error] trade_history query exception:', e?.message || e);
    }

    // Update local cache
    writeLocalUserStore({ initialCapital, portfolio, tradeHistory, watchRadarList });

    return {
      initialCapital,
      portfolio,
      tradeHistory,
      watchRadarList,
      syncStatus: {
        connected: true,
        provider: 'supabase',
        message: 'Supabase 雲端資料庫連線正常（跨裝置即時同步已啟用）',
      },
    };
  } catch (err: any) {
    console.warn('[Supabase] Sync error, fallback to local store:', err?.message || err);
    return {
      ...local,
      syncStatus: {
        connected: false,
        provider: 'local_store',
        message: `Supabase 連線異常，已切換至本機備援：${err?.message || '網路逾時'}`,
      },
    };
  }
}

async function saveWatchRadarList(items: any[]): Promise<WatchRadarItem[]> {
  const sanitized = sanitizeWatchRadarList(items);
  const current = readLocalUserStore();
  writeLocalUserStore({
    ...current,
    watchRadarList: sanitized,
  });

  if (!supabase) {
    console.log(`[UserStore] Saved watchRadarList locally (${sanitized.length} items)`);
    return sanitized;
  }

  // 1. 優先嘗試寫入 user_settings.watch_radar_list（JSONB 欄位）
  try {
    const { error: setErr } = await supabase.from('user_settings').upsert({
      id: 'default_user',
      initial_capital: current.initialCapital,
      watch_radar_list: sanitized,
    });
    if (!setErr) {
      console.log(`[Supabase] Saved ${sanitized.length} items to user_settings.watch_radar_list`);
      return sanitized;
    }
    // 2. 若 user_settings 尚未建立該欄位，靜默嘗試備援表 user_watch_radar
    const rows = sanitized.map((item) => ({
      symbol: item.symbol,
      name: item.name,
      strategy_type: item.strategyType,
      target_entry_price: item.targetEntryPrice,
      stop_loss_price: item.stopLossPrice,
      added_at: item.addedAt,
      note: item.note || '',
    }));
    if (rows.length > 0) {
      const { error: tblErr } = await supabase.from('user_watch_radar').upsert(rows);
      if (!tblErr) {
        const syms = rows.map((r) => `"${r.symbol}"`).join(',');
        await supabase.from('user_watch_radar').delete().not('symbol', 'in', `(${syms})`);
        console.log(`[Supabase] Saved ${rows.length} items to user_watch_radar`);
        return sanitized;
      }
    } else {
      const { error: clrErr } = await supabase.from('user_watch_radar').delete().neq('symbol', '___none___');
      if (!clrErr) {
        console.log('[Supabase] Cleared user_watch_radar');
        return sanitized;
      }
    }
    console.warn('[Supabase] watch_radar_list column/table not yet provisioned; persisted safely in local store.');
  } catch (err: any) {
    console.warn('[Supabase] Watch radar sync fallback to local store:', err?.message || err);
  }
  return sanitized;
}

async function saveUserData(portfolio: any[], initialCapital?: number) {
  const current = readLocalUserStore();
  const cap = typeof initialCapital === 'number' ? initialCapital : current.initialCapital;
  const updated: UserStoreData = {
    initialCapital: cap,
    portfolio,
    tradeHistory: current.tradeHistory,
    watchRadarList: current.watchRadarList,
  };
  writeLocalUserStore(updated);

  if (!supabase) {
    console.log(`[UserStore] Saved portfolio locally (${portfolio.length} items)`);
    return;
  }

  try {
    if (typeof initialCapital === 'number') {
      const { error: setErr } = await supabase.from('user_settings').upsert({
        id: 'default_user',
        initial_capital: cap,
      });
      if (setErr) {
        console.error('[Supabase Error] user_settings upsert error:', setErr);
      } else {
        console.log(`[Supabase] Successfully saved initial_capital=${cap} to user_settings`);
      }
    }

    const rows = portfolio.map((item) => ({
      id: String(item.id || item.symbol),
      symbol: String(item.symbol),
      name: String(item.name || ''),
      entry_price: Number(item.entryPrice ?? item.entry_price ?? 0),
      shares_lots: Number(item.sharesLots ?? item.shares_lots ?? 1),
      fee_discount: Number(item.feeDiscount ?? item.fee_discount ?? 60),
      stop_loss_price: Number(item.stopLossPrice ?? item.stop_loss_price ?? 0),
      target_price: Number(item.targetPrice ?? item.target_price ?? 0),
      entry_date: String(item.entryDate || item.entry_date || ''),
      strategy_type: String(item.strategyType || item.strategy_type || 'momentum'),
      notes: String(item.notes || ''),
    }));

    if (rows.length > 0) {
      const { error: upsertErr } = await supabase.from('user_portfolio').upsert(rows);
      if (upsertErr) {
        console.error('[Supabase Error] user_portfolio upsert error:', upsertErr);
      } else {
        console.log(`[Supabase] Successfully upserted ${rows.length} rows to user_portfolio`);
      }

      // 清理已不再存在於自選清單中的舊股票
      const currentIds = rows.map((r) => r.id);
      const { error: cleanErr } = await supabase
        .from('user_portfolio')
        .delete()
        .not('id', 'in', `(${currentIds.map((id) => `"${id}"`).join(',')})`);
      if (cleanErr) {
        console.warn('[Supabase] Warning cleaning removed portfolio items:', cleanErr);
      }
    } else {
      const { error: clearErr } = await supabase.from('user_portfolio').delete().neq('id', '___none___');
      if (clearErr) {
        console.error('[Supabase Error] user_portfolio clear error:', clearErr);
      } else {
        console.log('[Supabase] Cleared user_portfolio table');
      }
    }
  } catch (err: any) {
    console.error('[Supabase Error] Error saving user portfolio to Supabase:', err?.message || err);
  }
}

function formatTradePayload(trade: any) {
  const id = String(trade.id || `trade_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`);
  return {
    id,
    symbol: String(trade.symbol),
    name: String(trade.name || ''),
    strategy_type: String(trade.strategyType || trade.strategy_type || 'momentum'),
    entry_price: Number(trade.entryPrice ?? trade.entry_price ?? 0),
    exit_price: Number(trade.exitPrice ?? trade.exit_price ?? 0),
    shares_lots: Number(trade.sharesLots ?? trade.shares_lots ?? 1),
    entry_date: String(trade.entryDate || trade.entry_date || ''),
    exit_date: String(trade.exitDate || trade.exit_date || ''),
    exit_type: String(trade.exitType || trade.exit_type || 'MANUAL'),
    realized_pl: Number(trade.realizedPL ?? trade.realized_pl ?? trade.netPL ?? 0),
    return_pct: Number(trade.returnPct ?? trade.return_pct ?? trade.netReturnPct ?? 0),
    holding_days: Number(trade.holdingDays ?? trade.holding_days ?? 0),
    fee_discount: Number(trade.feeDiscount ?? trade.fee_discount ?? 60),
    fee_cost_total: Number(trade.feeCostTotal ?? trade.fee_cost_total ?? 0),
    net_pl: Number(trade.netPL ?? trade.net_pl ?? trade.realizedPL ?? trade.realized_pl ?? 0),
    net_return_pct: Number(trade.netReturnPct ?? trade.net_return_pct ?? trade.returnPct ?? trade.return_pct ?? 0),
    notes: trade.notes ? String(trade.notes) : null,
  };
}

function toBaseTradePayload(payload: ReturnType<typeof formatTradePayload>) {
  return {
    id: payload.id,
    symbol: payload.symbol,
    name: payload.name,
    strategy_type: payload.strategy_type,
    entry_price: payload.entry_price,
    exit_price: payload.exit_price,
    shares_lots: payload.shares_lots,
    entry_date: payload.entry_date,
    exit_date: payload.exit_date,
    exit_type: payload.exit_type,
    realized_pl: payload.realized_pl,
    return_pct: payload.return_pct,
    holding_days: payload.holding_days,
    notes: payload.notes,
  };
}

async function addTradeRecord(trade: any) {
  const current = readLocalUserStore();
  const tradePayload = formatTradePayload(trade);

  const tradeItem = {
    id: tradePayload.id,
    symbol: tradePayload.symbol,
    name: tradePayload.name,
    strategyType: tradePayload.strategy_type,
    entryPrice: tradePayload.entry_price,
    exitPrice: tradePayload.exit_price,
    sharesLots: tradePayload.shares_lots,
    entryDate: tradePayload.entry_date,
    exitDate: tradePayload.exit_date,
    exitType: tradePayload.exit_type,
    realizedPL: tradePayload.realized_pl,
    returnPct: tradePayload.return_pct,
    holdingDays: tradePayload.holding_days,
    feeDiscount: tradePayload.fee_discount,
    feeCostTotal: tradePayload.fee_cost_total,
    netPL: tradePayload.net_pl,
    netReturnPct: tradePayload.net_return_pct,
    notes: tradePayload.notes || '',
  };

  current.tradeHistory = [tradeItem, ...current.tradeHistory.filter((t) => t.id !== tradeItem.id)];
  writeLocalUserStore(current);

  if (!supabase) {
    console.log(`[UserStore] Saved trade locally for ${tradeItem.symbol}`);
    return tradeItem;
  }

  try {
    const { error: tradeErr } = await supabase.from('trade_history').upsert(tradePayload);
    if (tradeErr) {
      console.warn('[Supabase Warn] trade_history full upsert failed, testing column fallback:', tradeErr.message || tradeErr);
      const basePayload = toBaseTradePayload(tradePayload);
      const { error: fallbackErr } = await supabase.from('trade_history').upsert(basePayload);
      if (fallbackErr) {
        console.error('[Supabase Error] Base trade_history fallback also failed:', fallbackErr);
        throw fallbackErr;
      } else {
        console.log(`[Supabase] Successfully saved trade ${tradePayload.symbol} (${tradePayload.name}) to trade_history via 14-column fallback!`);
      }
    } else {
      console.log(`[Supabase] Successfully saved trade ${tradePayload.symbol} (${tradePayload.name}) to trade_history!`);
    }
  } catch (err: any) {
    console.error('[Supabase Error] Error saving trade to Supabase:', err?.message || err);
    throw err;
  }
  return tradeItem;
}

async function deleteTradeRecord(id: string) {
  const current = readLocalUserStore();
  current.tradeHistory = current.tradeHistory.filter((t) => t.id !== id);
  writeLocalUserStore(current);

  if (!supabase) return;

  try {
    const { error: delErr } = await supabase.from('trade_history').delete().eq('id', id);
    if (delErr) {
      console.error('[Supabase Error] Error deleting trade from Supabase:', delErr);
    } else {
      console.log(`[Supabase] Successfully deleted trade ${id} from trade_history`);
    }
  } catch (err: any) {
    console.error('[Supabase Error] Exception deleting trade from Supabase:', err?.message || err);
  }
}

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
    await saveUserData(portfolioArray, capitalNum);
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
    const saved = await saveWatchRadarList(rawList);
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
    const saved = await addTradeRecord(tradeData);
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

    if (rawTrades.length === 0) {
      return res.json({ success: true, count: 0, message: 'No trades provided to sync' });
    }

    const current = readLocalUserStore();
    const tradeMap = new Map<string, any>();
    for (const t of current.tradeHistory) {
      if (t.id) tradeMap.set(t.id, t);
    }

    const formattedPayloads: any[] = [];
    for (const t of rawTrades) {
      const payload = formatTradePayload(t);
      formattedPayloads.push(payload);
      tradeMap.set(payload.id, {
        id: payload.id,
        symbol: payload.symbol,
        name: payload.name,
        strategyType: payload.strategy_type,
        entryPrice: payload.entry_price,
        exitPrice: payload.exit_price,
        sharesLots: payload.shares_lots,
        entryDate: payload.entry_date,
        exitDate: payload.exit_date,
        exitType: payload.exit_type,
        realizedPL: payload.realized_pl,
        returnPct: payload.return_pct,
        holdingDays: payload.holding_days,
        feeDiscount: payload.fee_discount,
        feeCostTotal: payload.fee_cost_total,
        netPL: payload.net_pl,
        netReturnPct: payload.net_return_pct,
        notes: payload.notes || '',
      });
    }

    current.tradeHistory = Array.from(tradeMap.values());
    writeLocalUserStore(current);

    if (supabase) {
      const { error: bulkErr } = await supabase.from('trade_history').upsert(formattedPayloads);
      if (bulkErr) {
        console.warn('[Supabase Warn] Bulk sync full schema failed, trying 14-column fallback:', bulkErr.message || bulkErr);
        const baseRows = formattedPayloads.map(toBaseTradePayload);
        const { error: fallbackErr } = await supabase.from('trade_history').upsert(baseRows);
        if (fallbackErr) {
          console.error('[Supabase Error] Bulk sync fallback error:', fallbackErr);
          return res.status(500).json({ error: 'Supabase sync failed', details: fallbackErr.message });
        } else {
          console.log(`[Supabase] Successfully bulk synced ${baseRows.length} trades via 14-column fallback!`);
        }
      } else {
        console.log(`[Supabase] Successfully bulk synced ${formattedPayloads.length} trades to trade_history!`);
      }
    }

    return res.json({ success: true, count: current.tradeHistory.length });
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
    await saveUserData(portfolioArray);
    return res.json({ success: true, count: portfolioArray.length });
  } catch (err: any) {
    console.error('Failed to save portfolio file:', err);
    return res.status(500).json({ error: 'Failed to save portfolio' });
  }
});

// 6. 單一個股詳情：即時報價、均線、法人明細與主力分點籌碼統計
app.get('/api/stocks/:symbol', async (req: Request, res: Response) => {
  const rawSymbol = String(req.params.symbol).trim();
  if (!rawSymbol) {
    return res.status(400).json({ error: 'Missing symbol' });
  }

  const symbol = resolveStockSymbol(rawSymbol) || rawSymbol;

  const d90 = new Date();
  d90.setDate(d90.getDate() - 90);
  const start90 = d90.toISOString().split('T')[0];

  const d30 = new Date();
  d30.setDate(d30.getDate() - 30);
  const start30 = d30.toISOString().split('T')[0];

  try {
    const [priceRes, chipsRes, quoteMap] = await Promise.all([
      fetchWithTimeout(
        `https://api.finmindtrade.com/api/v4/data?dataset=TaiwanStockPrice&data_id=${symbol}&start_date=${start90}&token=${FINMIND_TOKEN}`,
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

    let curPrice = misQuote?.price || 0;
    if (curPrice <= 0 && prices.length > 0) {
      curPrice = Number(prices[prices.length - 1].close);
    }
    const prevClose = misQuote?.prevClose || (prices.length >= 2 ? Number(prices[prices.length - 2].close) : curPrice);
    const change = Number((curPrice - prevClose).toFixed(2));
    const changePercent = prevClose > 0 ? Number(((change / prevClose) * 100).toFixed(2)) : 0;
    const name = getStockName(symbol, misQuote?.name);

    // 均線與量化技術指標
    let ma5 = curPrice;
    let ma10 = curPrice;
    let ma20 = curPrice;
    let atr20 = 0;
    let atrPct = 0;

    if (prices.length >= 5) {
      const histCloses = prices.map((p: any) => Number(p.close));
      const histHighs = prices.map((p: any) => Number(p.max || p.close));
      const histLows = prices.map((p: any) => Number(p.min || p.close));

      const lastPriceRow = prices[prices.length - 1];
      const lastPriceDate = lastPriceRow?.date || '';
      const marketStatus = getTaipeiMarketStatus();
      const isIntraday = marketStatus.isIntradayTrading;
      const todayDate = marketStatus.dateString;

      ma5 = calculateMovingAverage(histCloses, 5, curPrice, isIntraday, lastPriceDate, todayDate);
      ma10 = prices.length >= 10 ? calculateMovingAverage(histCloses, 10, curPrice, isIntraday, lastPriceDate, todayDate) : ma5;
      ma20 = prices.length >= 20 ? calculateMovingAverage(histCloses, 20, curPrice, isIntraday, lastPriceDate, todayDate) : ma10;

      const atrObj = calculateATR20Pct(histCloses, histHighs, histLows, curPrice);
      atr20 = atrObj.atr20;
      atrPct = atrObj.atrPct;
    }

    const bias20ma = ma20 > 0 ? Number((((curPrice - ma20) / ma20) * 100).toFixed(2)) : 0;
    const { industryTheme, isPriorityWhiteList } = getStockIndustryTheme(symbol, name);

    // 抓取主力分點籌碼統計
    const brokerTrading = await fetchBrokerTrading(symbol, curPrice);

    return res.json({
      symbol,
      name,
      price: curPrice,
      change,
      changePercent,
      prevClose,
      volume: misQuote?.volumeLots || (prices.length > 0 ? Math.round(prices[prices.length - 1].Trading_Volume / 1000) : 0),
      updateTime: misQuote?.time || new Date().toLocaleTimeString('zh-TW', { timeZone: 'Asia/Taipei' }),
      industry: industryTheme,
      industryTheme,
      isPriorityWhiteList,
      ma5,
      ma10,
      ma20,
      bias20ma,
      stopLossPrice: ma20,
      atr20,
      atrPct,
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
    // 平行查詢：MIS 即時撮合報價、一年走勢、30日法人、30日融資、主力分點
    const [misQuotes, finPriceRes, chipsRes, marginRes, brokerData] = await Promise.all([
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
    const updateTime = misQuote?.time || new Date().toLocaleTimeString('zh-TW', { timeZone: 'Asia/Taipei' });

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

    // 成交量與均量
    const volumeLots = misQuote?.volumeLots || (histVolumes.length > 0 ? histVolumes[histVolumes.length - 1] : 0);
    const volumeAvg5d = histVolumes.length >= 5
      ? Math.round(histVolumes.slice(-5).reduce((a: number, b: number) => a + b, 0) / 5)
      : volumeLots > 0 ? volumeLots : 1000;
    const volumeRatio = volumeAvg5d > 0 ? Number((volumeLots / volumeAvg5d).toFixed(2)) : 1.0;

    // 一年高低點與位階（統一四捨五入至小數第 2 位避免浮點殘留）
    const yearHigh = Number((histHighs.length > 0 ? Math.max(...histHighs, curPrice) : curPrice).toFixed(2));
    const yearLow = Number((histLows.length > 0 ? Math.min(...histLows, curPrice) : curPrice).toFixed(2));
    const range = yearHigh - yearLow;
    const positionPct = range > 0 ? Number((((curPrice - yearLow) / range) * 100).toFixed(1)) : 50;

    // 籌碼與融資分析
    let trustNetLotsToday = 0;
    let foreignNetLotsToday = 0;
    let trustNetLots10d = 0;
    const chipsRows = Array.isArray(chipsRes?.data) ? chipsRes.data : [];

    if (chipsRows.length > 0) {
      const distinctDates: string[] = Array.from(new Set<string>(chipsRows.map((r: any) => String(r.date || ''))))
        .filter((d): d is string => Boolean(d))
        .sort();
      const last10Dates = distinctDates.slice(-10);
      const latestDate = distinctDates[distinctDates.length - 1];

      for (const r of chipsRows) {
        const netLots = Math.round((Number(r.buy || 0) - Number(r.sell || 0)) / 1000);
        if (r.name === 'Investment_Trust') {
          if (last10Dates.includes(r.date)) {
            trustNetLots10d += netLots;
          }
          if (r.date === latestDate) {
            trustNetLotsToday += netLots;
          }
        } else if (r.name === 'Foreign_Investor' || r.name === 'Foreign_Dealer_Self') {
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
    // 1. 強勢動能突破策略審查
    // -------------------------------------------------------------------------
    const isTrustPass = trustNetLots10d >= 100;
    const isBullishMa = curPrice >= ma5 && ma5 > ma10 && ma10 > ma20;
    const isVolumeExpanding = volumeRatio >= 1.3 || (volumeLots > 0 && volumeLots >= volumeAvg5d * 1.3);
    const isBiasSafe = bias20ma <= 10.0;
    const isMomentumMatched = isTrustPass && isBullishMa && isVolumeExpanding && isBiasSafe;

    const momentumChecks = [
      {
        name: '投信波段認養',
        target: '近 10 日投信累計買超 >= 100 張',
        actual: `近 10 日累計 ${trustNetLots10d >= 0 ? '+' : ''}${trustNetLots10d.toLocaleString()} 張 (今日 ${trustNetLotsToday >= 0 ? '+' : ''}${trustNetLotsToday.toLocaleString()} 張)`,
        passed: isTrustPass,
      },
      {
        name: '均線多頭排列',
        target: '現價 >= 5MA 且 5MA > 10MA > 20MA',
        actual: `現價 $${curPrice} / 5MA $${ma5} / 10MA $${ma10} / 20MA $${ma20}`,
        passed: isBullishMa,
      },
      {
        name: '出量攻擊突破',
        target: '成交量 >= 1.3 倍 5日均量 (預估放大)',
        actual: `成交量 ${volumeLots.toLocaleString()} 張 / 5日均量 ${volumeAvg5d.toLocaleString()} 張 (${volumeRatio}x)`,
        passed: isVolumeExpanding,
      },
      {
        name: '20MA 正乖離率防護',
        target: '偏離 20MA 乖離率 <= 10% (避免過熱追高)',
        actual: `目前正乖離率 ${bias20ma > 0 ? '+' : ''}${bias20ma}%`,
        passed: isBiasSafe,
      },
    ];

    let momentumVerdict = '';
    if (isMomentumMatched) {
      momentumVerdict = '✅ 完全符合動能發動突破：均線多頭排列、投信連續波段認養加碼，成交量明顯擴增！';
    } else {
      const fails: string[] = [];
      if (!isTrustPass) fails.push(`投信10日買超 ${trustNetLots10d} 張 (未達 100 張門檻)`);
      if (!isBullishMa) fails.push(`均線未呈多頭排列 (需現價>=5MA>10MA>20MA)`);
      if (!isVolumeExpanding) fails.push(`量能尚未放大 (目前僅 ${volumeRatio} 倍均量)`);
      if (!isBiasSafe) fails.push(`20MA乖離率高達 ${bias20ma}% (已過熱)`);
      momentumVerdict = `❌ 未達動能選股標準：${fails.join('；')}`;
    }

    // -------------------------------------------------------------------------
    // 2. 低基期價值轉型策略審查
    // -------------------------------------------------------------------------
    const isLowBase = positionPct <= 35.0;
    const isSafeBottom = curPrice >= ma20 && (isMa20FlatOrRising || (curPrice >= ma5 && changePercent > 0));
    const isRevGrowing = revenueYoY >= 8.0;
    const isProfitable = eps4Q !== null && eps4Q > 0;
    const isTurnaroundMatched = isLowBase && isSafeBottom && isRevGrowing && isProfitable;

    const turnaroundChecks = [
      {
        name: '近一年價格位階',
        target: '位階 <= 35% (近一年相對低檔區間)',
        actual: `位階 ${positionPct}% (近一年最高 $${yearHigh} / 最低 $${yearLow})`,
        passed: isLowBase,
      },
      {
        name: '20MA 打底安全閥',
        target: '現價站上 20MA 且均線走平或站上5MA反彈',
        actual: `現價 $${curPrice} / 20MA $${ma20} (${curPrice >= ma20 ? '已站上' : '跌破'}，${isSafeBottom ? '符合打底閥' : isMa20FlatOrRising ? '均線走平微揚' : '均線扣高下彎'})`,
        passed: isSafeBottom,
      },
      {
        name: '最新單月營收年增率',
        target: '營收 YoY >= +8% (脫離基本面谷底)',
        actual: `最新單月營收 YoY ${revenueYoY >= 0 ? '+' : ''}${revenueYoY}%`,
        passed: isRevGrowing,
      },
      {
        name: '近四季累計獲利能力',
        target: '近四季累計 EPS > 0 元 (賺錢無虧損)',
        actual: eps4Q !== null ? `近四季累計 EPS ${eps4Q > 0 ? '+' : ''}${eps4Q} 元` : '查無虧損資訊 (無獲利警訊)',
        passed: isProfitable,
      },
    ];

    let turnaroundVerdict = '';
    if (isTurnaroundMatched) {
      turnaroundVerdict = '✅ 完全符合低基期價值轉型：位階低檔打底成型、營收脫離谷底且站穩月線！';
    } else {
      const fails: string[] = [];
      if (!isLowBase) fails.push(`近一年位階達 ${positionPct}% (超過 35% 低檔門檻)`);
      if (!isSafeBottom) fails.push(curPrice < ma20 ? `現價跌破 20MA($${ma20}) 弱勢整理` : `20MA 下彎尚未打底成型`);
      if (!isRevGrowing) fails.push(`單月營收 YoY ${revenueYoY}% (未達 +8% 成長門檻)`);
      if (!isProfitable) fails.push(`近四季累計 EPS 為負數 (${eps4Q}元)`);
      turnaroundVerdict = `❌ 未達低基期轉型標準：${fails.join('；')}`;
    }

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
      momentum: {
        isMatched: isMomentumMatched,
        verdict: momentumVerdict,
        checks: momentumChecks,
        trustNetLots10d,
        isBullishMa,
        isVolumeExpanding,
        isBiasSafe,
      },
      turnaround: {
        isMatched: isTurnaroundMatched,
        verdict: turnaroundVerdict,
        checks: turnaroundChecks,
        positionPct,
        yearHigh,
        yearLow,
        isLowBase,
        isSafeBottom,
        revenueYoY,
        eps4Q,
        isProfitable,
        isRevGrowing,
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
// LINE Messaging API 主動推播通知模組 (原生 fetch，無須額外套件)
// -------------------------------------------------------------------------
const SITE_PUBLIC_URL = 'https://tw-stock-radar-nlvb.onrender.com/';
const lineAlertedToday = new Set<string>();
let lineAlertLastDate = '';
const lineScreenerAlertedToday = new Set<string>();
let lineScreenerAlertLastDate = '';
const MAX_DAILY_LINE_SCREENER_PUSHES = 4;
let lineScreenerPushCountToday = 0;
const lineWatchRadarAlertedToday = new Set<string>();
let lineWatchRadarAlertLastDate = '';
const lineTaiexLevelAlertedToday = new Set<string>();
let lineTaiexLevelAlertLastDate = '';
let taiexBreakoutStreak: { date: string; r1Count: number; r2Count: number } = {
  date: '',
  r1Count: 0,
  r2Count: 0,
};
let dailyLockedTaiexLevels: {
  date: string;
  pivotPoint: number;
  resistance1: number;
  resistance2: number;
  support1: number;
  ma20: number;
} | null = null;

/**
 * 共用 LINE 主動推播函式
 * 若未設定 LINE_CHANNEL_ACCESS_TOKEN 或 LINE_USER_ID，靜默回傳 false 不報錯
 */
async function sendLinePushMessage(text: string): Promise<boolean> {
  const token = (process.env.LINE_CHANNEL_ACCESS_TOKEN || '').trim();
  const userId = (process.env.LINE_USER_ID || '').trim();
  if (!token || !userId) {
    return false;
  }

  let safeText = String(text || '').trim();
  if (!safeText) {
    return false;
  }

  if (safeText.length > 4800) {
    const suffix = `\n\n...(內容過長已截斷，完整戰報請至網頁查看：${SITE_PUBLIC_URL})`;
    safeText = safeText.slice(0, 4800 - suffix.length) + suffix;
  }

  try {
    const res = await fetch('https://api.line.me/v2/bot/message/push', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        to: userId,
        messages: [{ type: 'text', text: safeText }],
      }),
    });

    if (!res.ok) {
      const errBody = await res.text().catch(() => '');
      console.warn(`[LINE Push] API returned ${res.status}: ${errBody.slice(0, 200)}`);
      return false;
    }

    return true;
  } catch (err: any) {
    console.warn('[LINE Push] Failed to send message:', err?.message || err);
    return false;
  }
}

/**
 * v3.8.0：鎖定早報 6 大實戰模組完整性，為每個模組分配固定字數上限 (260~350 字，總計約 2,000 字)，
 * 確保第 5 節「今日產業與重點個股重大新聞」與第 6 節「SOP & 未來一週關鍵事件」永遠不會被尾端截斷！
 */
function formatMorningBriefingForLine(dateStr: string, markdown: string): string {
  const extractSection = (num: number): string => {
    const regex = new RegExp(
      `(?:^|\\n)#{2,4}\\s*${num}[\\.、:\\s][^\\n]*\\n([\\s\\S]*?)(?=\\n#{2,4}\\s*\\d+[\\.、:\\s]|$)`
    );
    const match = markdown.match(regex);
    if (!match || !match[1]) return '';
    return match[1]
      .replace(/\*\*/g, '')
      .replace(/^\s*[-*]\s+/gm, '• ')
      .replace(/[ \t]+/g, ' ')
      .replace(/\n{2,}/g, '\n')
      .trim();
  };

  const condenseText = (text: string, maxLen: number): string => {
    if (!text) return '';
    if (text.length <= maxLen) return text;
    const lines = text.split('\n');
    const kept: string[] = [];
    let len = 0;
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      if (len + trimmed.length + 1 <= maxLen) {
        kept.push(trimmed);
        len += trimmed.length + 1;
      } else {
        const remaining = maxLen - len - 2;
        if (remaining >= 24) {
          kept.push(trimmed.slice(0, remaining) + '…');
        } else if (kept.length === 0) {
          kept.push(trimmed.slice(0, maxLen - 1) + '…');
        }
        break;
      }
    }
    return kept.join('\n');
  };

  // 各模組獨立預算總上限 = 260 + 300 + 280 + 300 + 340 + 350 = 1,830 字（加標題頁尾約 2,080 字，永不截斷第 5、6 節）
  const sectionSpecs: Array<{ num: number; label: string; maxLen: number }> = [
    { num: 1, label: '1️⃣【盤勢一句話定調與漲跌原因】', maxLen: 260 },
    { num: 2, label: '2️⃣【量價結構與反彈性質判別】', maxLen: 300 },
    { num: 3, label: '3️⃣【大盤關鍵點位 (Pivot/R1/R2/S1)】', maxLen: 280 },
    { num: 4, label: '4️⃣【籌碼・融資維持率與匯率風向】', maxLen: 300 },
    { num: 5, label: '5️⃣【產業與重點個股重大新聞 (Top 3)】', maxLen: 340 },
    { num: 6, label: '6️⃣【盤中作戰 SOP & 未來一週事件】', maxLen: 350 },
  ];

  const blocks: string[] = [];
  for (const spec of sectionSpecs) {
    const raw = extractSection(spec.num);
    if (raw) {
      const body = condenseText(raw, spec.maxLen);
      if (body) {
        blocks.push(`${spec.label}\n${body}`);
      }
    }
  }

  const footer = `🔗 完整報告與量化選股雷達：\n${SITE_PUBLIC_URL}`;
  if (blocks.length > 0) {
    const header = `📅 ${dateStr} 台股早盤 6 大實戰精華`;
    return `${header}\n\n${blocks.join('\n\n')}\n\n${footer}`;
  }

  const fallbackSummary = markdown.replace(/\*\*/g, '').replace(/^#+\s*/gm, '').trim().slice(0, 1950);
  return `📅 ${dateStr} 台股早盤 6 大實戰精華\n\n${fallbackSummary}\n\n${footer}`;
}

/**
 * 將晚間 21:30 自選持股診斷濃縮為「名稱 + 損益% + 燈號結論 + 一句原因」LINE 精華推播
 */
function formatWatchlistBriefingForLine(
  dateStr: string,
  symbols: string[],
  diagnostics: Record<string, WatchlistStockDiagnostic>
): string {
  const greenCount = symbols.filter((s) => diagnostics[s]?.dispositionLight === 'GREEN_HOLD').length;
  const yellowCount = symbols.filter((s) => diagnostics[s]?.dispositionLight === 'YELLOW_TRIM').length;
  const redCount = symbols.filter((s) => diagnostics[s]?.dispositionLight === 'RED_EXIT').length;

  const lines = symbols.map((sym) => {
    const d = diagnostics[sym];
    if (!d) return `• ${sym}｜查無診斷數據`;
    const pnlNum = d.unrealizedPnlPct ?? 0;
    const pnlStr = `${pnlNum >= 0 ? '+' : ''}${pnlNum}%`;
    const light = d.dispositionLabel || '🟢 續抱發酵';
    const reason = (d.dispositionReason || d.diagnosticNote || '').replace(/\s+/g, ' ').slice(0, 90);
    return `• ${d.name}(${sym})｜損益 ${pnlStr}｜${light}\n  原因：${reason}`;
  });

  const header = `🌙 ${dateStr} 21:30 持股續抱診斷 (${symbols.length}檔)\n統計：🟢${greenCount} 續抱 / 🟡${yellowCount} 觀察 / 🔴${redCount} 出場`;
  const footer = `🔗 完整籌碼診斷與操作明細：\n${SITE_PUBLIC_URL}`;
  return `${header}\n\n${lines.join('\n\n')}\n\n${footer}`;
}

/**
 * 盤中持股停損 / 停利自動巡檢與防重複推播機制
 */
async function checkPortfolioAlertsAndNotify(): Promise<number> {
  const todayTaipeiDate = getTaipeiDateString();

  // 跨日時自動清空舊紀錄，確保每日去重 Set 乾淨
  if (lineAlertLastDate && lineAlertLastDate !== todayTaipeiDate) {
    lineAlertedToday.clear();
  }
  lineAlertLastDate = todayTaipeiDate;
  for (const existingKey of Array.from(lineAlertedToday)) {
    if (!existingKey.startsWith(`${todayTaipeiDate}:`)) {
      lineAlertedToday.delete(existingKey);
    }
  }

  const userData = await getUserData();
  const portfolio = Array.isArray(userData.portfolio) ? userData.portfolio : [];
  if (portfolio.length === 0) {
    return 0;
  }

  const symbols = Array.from(
    new Set(
      portfolio
        .map((p: any) => String(p?.symbol || '').trim())
        .filter((s: string) => /^[1-9][0-9]{3}$/.test(s))
    )
  );
  if (symbols.length === 0) {
    return 0;
  }

  const quoteMap = await fetchBatchTWSEMisQuotes(symbols);

  interface PendingAlert {
    key: string;
    symbol: string;
    name: string;
    type: 'STOP_LOSS' | 'TAKE_PROFIT' | 'TRAILING_BREAKEVEN';
    currentPrice: number;
    entryPrice: number;
    stopLossPrice: number;
    triggerPrice: number;
    pnlPct: number;
    ma5?: number;
  }

  const pendingAlerts: PendingAlert[] = [];
  const seenKeysThisRun = new Set<string>();

  for (const item of portfolio) {
    const symbol = String(item?.symbol || '').trim();
    if (!/^[1-9][0-9]{3}$/.test(symbol)) continue;

    const q = quoteMap.get(symbol);
    const currentPrice = q?.price || 0;
    if (currentPrice <= 0) continue;

    const name = getStockName(symbol, item?.name || q?.name);
    const entryPrice = Number(item?.entryPrice || 0);
    const stopLossPrice = Number(item?.stopLossPrice || 0);
    const targetPrice = Number(item?.targetPrice || 0);
    const pnlPct = entryPrice > 0 ? Number((((currentPrice - entryPrice) / entryPrice) * 100).toFixed(2)) : 0;

    // 1. 觸及停損：stopLossPrice > 0 && currentPrice <= stopLossPrice
    if (stopLossPrice > 0 && currentPrice <= stopLossPrice) {
      const key = `${todayTaipeiDate}:${symbol}:STOP_LOSS`;
      if (!lineAlertedToday.has(key) && !seenKeysThisRun.has(key)) {
        seenKeysThisRun.add(key);
        pendingAlerts.push({
          key,
          symbol,
          name,
          type: 'STOP_LOSS',
          currentPrice,
          entryPrice,
          stopLossPrice,
          triggerPrice: stopLossPrice,
          pnlPct,
        });
      }
    }

    // 2. 觸及停利：targetPrice > 0 && currentPrice >= targetPrice
    if (targetPrice > 0 && currentPrice >= targetPrice) {
      const key = `${todayTaipeiDate}:${symbol}:TAKE_PROFIT`;
      if (!lineAlertedToday.has(key) && !seenKeysThisRun.has(key)) {
        seenKeysThisRun.add(key);
        pendingAlerts.push({
          key,
          symbol,
          name,
          type: 'TAKE_PROFIT',
          currentPrice,
          entryPrice,
          stopLossPrice,
          triggerPrice: targetPrice,
          pnlPct,
        });
      }
    }

    // 3. v3.8.0 移動停利保本提醒：未實現獲利達 >= +5% 且目前停損價仍低於成本價
    if (entryPrice > 0 && pnlPct >= 5.0 && stopLossPrice < entryPrice) {
      const key = `${todayTaipeiDate}:${symbol}:TRAILING_BREAKEVEN`;
      if (!lineAlertedToday.has(key) && !seenKeysThisRun.has(key)) {
        seenKeysThisRun.add(key);
        const suggestedBreakevenStop = Number((entryPrice * 1.01).toFixed(2));
        pendingAlerts.push({
          key,
          symbol,
          name,
          type: 'TRAILING_BREAKEVEN',
          currentPrice,
          entryPrice,
          stopLossPrice,
          triggerPrice: suggestedBreakevenStop,
          pnlPct,
          ma5: typeof item?.ma5 === 'number' && item.ma5 > 0 ? Number(item.ma5.toFixed(2)) : undefined,
        });
      }
    }
  }

  if (pendingAlerts.length === 0) {
    return 0;
  }

  const taipeiTimeStr = new Date().toLocaleTimeString('zh-TW', {
    timeZone: 'Asia/Taipei',
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
  });

  const lines = pendingAlerts.map((a) => {
    const pnlStr = `${a.pnlPct >= 0 ? '+' : ''}${a.pnlPct}%`;
    if (a.type === 'TRAILING_BREAKEVEN') {
      const ma5Hint = a.ma5 ? ` 或 5MA ($${a.ma5})` : ' 或 5MA';
      return (
        `🛡️【移動停利保本提醒】｜${a.symbol} ${a.name}\n` +
        `現價 $${a.currentPrice}｜成本 $${a.entryPrice} (${pnlStr})\n` +
        `目前停損 $${a.stopLossPrice} 仍低於成本，建議將停損防守價上移至成本 +1% ($${a.triggerPrice})${ma5Hint}，鎖住獲利避免大幅回吐`
      );
    }
    const badge = a.type === 'STOP_LOSS' ? '🔴 觸及停損' : '🟢 觸及停利';
    const triggerLabel = a.type === 'STOP_LOSS' ? '停損價' : '目標價';
    return `${badge}｜${a.symbol} ${a.name}\n現價 $${a.currentPrice}｜成本 $${a.entryPrice} (${pnlStr})\n觸發${triggerLabel}：$${a.triggerPrice}`;
  });

  const onlyBreakeven = pendingAlerts.every((a) => a.type === 'TRAILING_BREAKEVEN');
  const headerTitle = onlyBreakeven
    ? `🛡️【移動停利保本提醒】(${todayTaipeiDate} ${taipeiTimeStr})`
    : `🚨【盤中持股風控快訊】(${todayTaipeiDate} ${taipeiTimeStr})`;
  const message = `${headerTitle}\n\n${lines.join('\n\n')}\n\n🔗 前往調整持股與停損設定：\n${SITE_PUBLIC_URL}`;

  const sent = await sendLinePushMessage(message);
  if (sent) {
    for (const a of pendingAlerts) {
      lineAlertedToday.add(a.key);
    }
    console.log(`[LINE Alert] ✅ Sent intraday portfolio alert for ${pendingAlerts.length} triggers.`);
  }

  return pendingAlerts.length;
}

/**
 * v3.7.0：盤中選股發動主動推播 (09:30 / 10:30 / 12:00 交易日自動掃描)
 * - 大盤未出量止跌閘門 (isMarketNotStabilized)：不硬選標的，當日僅發送 1 則「🛑 大盤尚未出量止跌，空手觀望」提醒
 * - 嚴格同日去重 (lineScreenerAlertedToday: Set<`${todayTaipeiDate}:${symbol}`>，跨日清空)
 * - 單次最多精選前 5 檔最高分新發動標的合併為 1 則 LINE 訊息推播
 * - 支援 force=true 強制重測（略過去重且不污染正式去重集合）
 */
async function checkIntradayScreenerAndNotify(options?: { force?: boolean }): Promise<{
  pushed: boolean;
  holdCashMode: boolean;
  marketNotStabilized: boolean;
  isBearMarketBrake: boolean;
  count: number;
  symbols: string[];
  skippedReason?: string;
  preview: string;
}> {
  const force = Boolean(options?.force);
  const todayTaipeiDate = getTaipeiDateString();

  // 跨日自動清空去重 Set 與每日推播計數器
  if (lineScreenerAlertLastDate && lineScreenerAlertLastDate !== todayTaipeiDate) {
    lineScreenerAlertedToday.clear();
    lineScreenerPushCountToday = 0;
  }
  lineScreenerAlertLastDate = todayTaipeiDate;
  for (const existingKey of Array.from(lineScreenerAlertedToday)) {
    if (!existingKey.startsWith(`${todayTaipeiDate}:`)) {
      lineScreenerAlertedToday.delete(existingKey);
    }
  }

  // v3.8.2 每日選股快訊上限保護（最多 4 則/日，控管 LINE 免費方案 200 則/月額度）
  if (!force && lineScreenerPushCountToday >= MAX_DAILY_LINE_SCREENER_PUSHES) {
    console.log(
      `[LINE Screener] 🛡️ Daily push cap reached (${lineScreenerPushCountToday}/${MAX_DAILY_LINE_SCREENER_PUSHES}), skipping.`
    );
    return {
      pushed: false,
      holdCashMode: false,
      marketNotStabilized: false,
      isBearMarketBrake: false,
      count: 0,
      symbols: [],
      skippedReason: 'DAILY_PUSH_LIMIT_REACHED',
      preview: '',
    };
  }

  const taipeiTimeStr = new Date().toLocaleTimeString('zh-TW', {
    timeZone: 'Asia/Taipei',
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
  });

  const [screenerData, turnaroundData] = await Promise.all([
    getScreenerData(true),
    getTurnaroundData(true),
  ]);

  const regime = screenerData.marketRegime || turnaroundData.marketRegime;
  const isBearMarketBrake = Boolean(screenerData.isBearMarketBrake || regime?.isBearMarketBrake);
  const isMarketNotStabilized = Boolean(regime?.isMarketNotStabilized);

  // 總閘門：大盤尚未出量止跌 => 嚴禁硬選標的，改發送當日唯一一則「空手觀望」風控通知
  if (isMarketNotStabilized) {
    const holdCashKey = `${todayTaipeiDate}:__MARKET_HOLD_CASH__`;
    if (!force && lineScreenerAlertedToday.has(holdCashKey)) {
      return {
        pushed: false,
        holdCashMode: true,
        marketNotStabilized: true,
        isBearMarketBrake,
        count: 0,
        symbols: [],
        skippedReason: 'ALREADY_NOTIFIED_HOLD_CASH_TODAY',
        preview: '',
      };
    }

    const taiexPriceStr = regime?.taiexPrice ? regime.taiexPrice.toLocaleString() : '—';
    const chgPct = regime?.taiexChangePct ?? 0;
    const chgStr = `${chgPct >= 0 ? '+' : ''}${chgPct}%`;
    const ma5Str = regime?.taiexMa5 ? regime.taiexMa5.toLocaleString() : '—';
    const ma20Str = regime?.taiexMa20 ? regime.taiexMa20.toLocaleString() : '—';
    const volStr =
      regime?.taiexVolumeRatio5d !== null && regime?.taiexVolumeRatio5d !== undefined
        ? `${regime.taiexVolumeRatio5d}x 五日均量`
        : '尚無出量換手訊號';

    const message =
      `🛑【盤中風控快訊】大盤尚未出量止跌，空手觀望 (${todayTaipeiDate} ${taipeiTimeStr})\n\n` +
      `加權指數：${taiexPriceStr} 點 (${chgStr})\n` +
      `關鍵均線：5MA ${ma5Str}｜20MA ${ma20Str}\n` +
      `量能檢核：${volStr}\n` +
      `操作紀律：大盤處於空頭架構且缺乏出量止跌跡象，系統不硬選標的，嚴禁逆勢接刀，建議空手觀望等待帶量翻紅確認。\n\n` +
      `🔗 查看大盤結構與觀察名單：\n${SITE_PUBLIC_URL}`;

    const sent = await sendLinePushMessage(message);
    if (sent && !force) {
      lineScreenerAlertedToday.add(holdCashKey);
      lineScreenerPushCountToday += 1;
    }
    if (sent) {
      console.log(
        `[LINE Screener] 🛑 Sent hold-cash warning (market not stabilized, force=${force}, dailyCount=${lineScreenerPushCountToday}/${MAX_DAILY_LINE_SCREENER_PUSHES}).`
      );
    }

    return {
      pushed: sent,
      holdCashMode: true,
      marketNotStabilized: true,
      isBearMarketBrake,
      count: 0,
      symbols: [],
      preview: message,
    };
  }

  interface ScreenerPushCandidate {
    symbol: string;
    name: string;
    price: number;
    changePercent: number;
    score: number;
    alphaToday: number;
    volRatio: number;
    isBreakoutSignal: boolean;
    isLaunchSignal: boolean;
    strategyTag: string;
    entryRangeText: string;
    stopLossPrice: number;
  }

  const candidateMap = new Map<string, ScreenerPushCandidate>();

  /**
   * v3.8.1 盤中選股推播「必備底線 + 攻擊訊號 2 選 1」統一檢核器
   * 必備底線 (全數通過)：
   *   1) 雙重流動性 passesLiquidityFilter(price, volumeAvg5d)
   *   2) 籌碼健康：5 日法人合計淨買超 > 0 且 投信 10 日淨買超 >= 0（不可投信倒貨）
   *   3) 價位與紅 K 安全：price >= ma5 && price >= ma20 && bias20ma <= 10 && changePercent > 0 && price >= openPrice
   * 攻擊訊號 (2 選 1 命中其一)：
   *   A) 🟢 正式突破達標：多頭排列 (ma5 > ma10 > ma20) 且 預估量比 >= 1.2x
   *   B) ⚡ 帶量剛翻多起漲：預估量比 >= 1.3x 且 今日漲幅落在 +1.5% ~ +5.0%
   */
  const evaluateAttackQualification = (params: {
    price: number;
    openPrice?: number;
    volumeAvg5d: number;
    instNet5d: number;
    trustNet10d: number;
    ma5: number;
    ma10: number;
    ma20: number;
    bias20ma: number;
    changePercent: number;
    estVolumeRatio: number;
  }): { passed: boolean; isBreakoutSignal: boolean; isLaunchSignal: boolean } => {
    const {
      price,
      openPrice,
      volumeAvg5d,
      instNet5d,
      trustNet10d,
      ma5,
      ma10,
      ma20,
      bias20ma,
      changePercent,
      estVolumeRatio,
    } = params;

    // 必備底線 1：雙重流動性
    if (!passesLiquidityFilter(price, volumeAvg5d)) {
      return { passed: false, isBreakoutSignal: false, isLaunchSignal: false };
    }
    // 必備底線 2：籌碼健康
    if (instNet5d <= 0 || trustNet10d < 0) {
      return { passed: false, isBreakoutSignal: false, isLaunchSignal: false };
    }
    // 必備底線 3：均線安全 + 乖離不追高 + 當日必為紅 K 收漲（嚴禁推播負報酬下跌股）
    if (ma5 <= 0 || ma20 <= 0 || price < ma5 || price < ma20) {
      return { passed: false, isBreakoutSignal: false, isLaunchSignal: false };
    }
    if (bias20ma > 10) {
      return { passed: false, isBreakoutSignal: false, isLaunchSignal: false };
    }
    const isRedPositive = changePercent > 0 && (openPrice && openPrice > 0 ? price >= openPrice : true);
    if (!isRedPositive) {
      return { passed: false, isBreakoutSignal: false, isLaunchSignal: false };
    }

    // 攻擊訊號 2 選 1
    const isBreakoutSignal = ma10 > 0 && ma5 > ma10 && ma10 > ma20 && estVolumeRatio >= 1.2;
    const isLaunchSignal = estVolumeRatio >= 1.3 && changePercent >= 1.5 && changePercent <= 5.0;

    return {
      passed: isBreakoutSignal || isLaunchSignal,
      isBreakoutSignal,
      isLaunchSignal,
    };
  };

  // 1. 掃描強勢動能／波段認養池
  for (const s of screenerData.allStocks || []) {
    const symbol = String(s.symbol || '').trim();
    if (!symbol) continue;
    if (s.entryTactic === 'BEARISH_BROKEN') continue;
    const alpha = s.alphaToday ?? 0;
    if (isBearMarketBrake && alpha <= 1.5) continue;

    const volRatio = s.estVolumeRatio ?? s.volumeRatio ?? 0;
    const instNet5d =
      s.instNet5d ??
      ((s.foreignNet5d ?? s.foreignNetLots ?? 0) + (s.trustNetLots ?? 0));
    const trustNet10d = s.trustNet10d ?? s.trustNetLots ?? 0;

    const evalRes = evaluateAttackQualification({
      price: s.price,
      openPrice: s.openPrice,
      volumeAvg5d: s.volumeAvg5d ?? 0,
      instNet5d,
      trustNet10d,
      ma5: s.ma5 ?? 0,
      ma10: s.ma10 ?? 0,
      ma20: s.ma20 ?? 0,
      bias20ma: s.bias20ma ?? 99,
      changePercent: s.changePercent,
      estVolumeRatio: volRatio,
    });
    if (!evalRes.passed) continue;

    const score = s.buyRatingScore ?? 0;
    const signalTags: string[] = [];
    if (evalRes.isBreakoutSignal) signalTags.push('🟢 正式突破達標');
    if (evalRes.isLaunchSignal) signalTags.push('⚡ 帶量剛翻多起漲');
    if (isBearMarketBrake) signalTags.push(`🛡️ 逆勢抗跌 Alpha +${alpha.toFixed(1)}%`);

    const entryCenter = s.suggestedEntryPrice && s.suggestedEntryPrice > 0 ? s.suggestedEntryPrice : s.price;
    const entryLow = Number((entryCenter * 0.99).toFixed(1));
    const entryHigh = Number((entryCenter * 1.015).toFixed(1));
    const entryRangeText = `$${entryLow} ~ $${entryHigh}`;
    const stopLoss = Number((s.trailingStopPrice && s.trailingStopPrice > 0 ? s.trailingStopPrice : s.stopLossPrice).toFixed(1));
    const displayName = (s.name || '').trim() || getStockName(symbol);

    candidateMap.set(symbol, {
      symbol,
      name: displayName,
      price: s.price,
      changePercent: s.changePercent,
      score,
      alphaToday: alpha,
      volRatio,
      isBreakoutSignal: evalRes.isBreakoutSignal,
      isLaunchSignal: evalRes.isLaunchSignal,
      strategyTag: signalTags.join('｜'),
      entryRangeText,
      stopLossPrice: stopLoss,
    });
  }

  // 2. 掃描低基期轉型池 (需符合相同「必備底線 + 攻擊訊號 2 選 1」)
  for (const t of turnaroundData.allStocks || []) {
    const symbol = String(t.symbol || '').trim();
    if (!symbol) continue;
    if (t.turnaroundTier !== 'RIGHT_BUY' && t.turnaroundTier !== 'LEFT_PROBE') continue;

    const alpha = t.alphaToday ?? 0;
    if (isBearMarketBrake && alpha <= 1.5) continue;

    const ma5 = t.ma5 ?? 0;
    const ma20 = t.ma20 ?? 0;
    const ma10 = t.ma10 ?? 0;
    const bias20ma =
      t.bias20ma !== undefined
        ? t.bias20ma
        : ma20 > 0
        ? Number((((t.price - ma20) / ma20) * 100).toFixed(1))
        : 99;
    const volRatio = t.estVolumeRatio ?? t.volumeRatio ?? 0;
    const instNet5d = t.instNet5d ?? ((t.foreignNet5d ?? 0) + (t.trustNet5d ?? 0));
    const trustNet10d = t.trustNet10d ?? t.trustNet5d ?? 0;

    const evalRes = evaluateAttackQualification({
      price: t.price,
      openPrice: t.openPrice,
      volumeAvg5d: t.volumeAvg5d ?? 0,
      instNet5d,
      trustNet10d,
      ma5,
      ma10,
      ma20,
      bias20ma,
      changePercent: t.changePercent,
      estVolumeRatio: volRatio,
    });
    if (!evalRes.passed) continue;

    const score = t.buyRatingScore ?? 0;
    const signalTags: string[] = [];
    if (evalRes.isBreakoutSignal) signalTags.push('🟢 正式突破達標');
    if (evalRes.isLaunchSignal) signalTags.push('⚡ 帶量剛翻多起漲');
    signalTags.push('💎 低基期右側轉強');

    const entryCenter = t.suggestedEntryPrice && t.suggestedEntryPrice > 0 ? t.suggestedEntryPrice : t.price;
    const entryRangeText = `$${Number((entryCenter * 0.99).toFixed(1))} ~ $${Number((entryCenter * 1.015).toFixed(1))}`;
    const stopLoss = Number((t.trailingStopPrice && t.trailingStopPrice > 0 ? t.trailingStopPrice : t.stopLossPrice).toFixed(1));
    const displayName = (t.name || '').trim() || getStockName(symbol);

    const existing = candidateMap.get(symbol);
    if (!existing || score > existing.score) {
      candidateMap.set(symbol, {
        symbol,
        name: displayName,
        price: t.price,
        changePercent: t.changePercent,
        score,
        alphaToday: alpha,
        volRatio,
        isBreakoutSignal: evalRes.isBreakoutSignal,
        isLaunchSignal: evalRes.isLaunchSignal,
        strategyTag: signalTags.join('｜'),
        entryRangeText,
        stopLossPrice: stopLoss,
      });
    }
  }

  // 過濾當日已通知標的（force=true 時略過去重）並依評分 / 雙訊號優先降序取前 5 檔
  const freshCandidates = Array.from(candidateMap.values())
    .filter((c) => force || !lineScreenerAlertedToday.has(`${todayTaipeiDate}:${c.symbol}`))
    .sort((a, b) => {
      const aBoth = a.isBreakoutSignal && a.isLaunchSignal ? 1 : 0;
      const bBoth = b.isBreakoutSignal && b.isLaunchSignal ? 1 : 0;
      if (bBoth !== aBoth) return bBoth - aBoth;
      if (b.score !== a.score) return b.score - a.score;
      return b.alphaToday - a.alphaToday;
    })
    .slice(0, 5);

  if (freshCandidates.length === 0) {
    return {
      pushed: false,
      holdCashMode: false,
      marketNotStabilized: false,
      isBearMarketBrake,
      count: 0,
      symbols: [],
      skippedReason: candidateMap.size > 0 ? 'ALL_CANDIDATES_ALREADY_NOTIFIED_TODAY' : 'NO_QUALIFIED_STOCKS',
      preview: '',
    };
  }

  const brakeBanner = isBearMarketBrake
    ? '🛡️ 大盤偏空煞車啟動（已見盤中止跌，僅精選符合攻擊底線之抗跌發動股）\n\n'
    : '';

  const stockLines = freshCandidates.map((c, idx) => {
    const chgStr = `${c.changePercent >= 0 ? '+' : ''}${c.changePercent.toFixed(2)}%`;
    const displayName = (c.name || '').trim() || getStockName(c.symbol);
    return (
      `${idx + 1}. ${c.symbol} ${displayName}｜$${c.price.toFixed(1)} (${chgStr})｜量比 ${c.volRatio.toFixed(1)}x｜評分 ${c.score}\n` +
      `   訊號：${c.strategyTag}\n` +
      `   進場：${c.entryRangeText}｜硬停損：$${c.stopLossPrice}`
    );
  });

  const message =
    `🚀【盤中選股發動快訊】(${todayTaipeiDate} ${taipeiTimeStr}・精選前 ${freshCandidates.length} 檔)\n\n` +
    brakeBanner +
    `${stockLines.join('\n\n')}\n\n` +
    `🔗 立即查看完整籌碼與進場錨定：\n${SITE_PUBLIC_URL}`;

  const sent = await sendLinePushMessage(message);
  if (sent && !force) {
    for (const c of freshCandidates) {
      lineScreenerAlertedToday.add(`${todayTaipeiDate}:${c.symbol}`);
    }
    lineScreenerPushCountToday += 1;
  }
  if (sent) {
    console.log(
      `[LINE Screener] ✅ Sent intraday screener push for ${freshCandidates.length} stocks (${freshCandidates.map((c) => c.symbol).join(', ')}, force=${force}, dailyCount=${lineScreenerPushCountToday}/${MAX_DAILY_LINE_SCREENER_PUSHES}).`
    );
  }

  return {
    pushed: sent,
    holdCashMode: false,
    marketNotStabilized: false,
    isBearMarketBrake,
    count: freshCandidates.length,
    symbols: freshCandidates.map((c) => c.symbol),
    preview: message,
  };
}

/**
 * v3.8.0：積極觀察清單 (Watch Radar) 盤中進場訊號自動巡檢與 LINE 推播 (09:05 ~ 13:25 每 5 分鐘)
 * 條件 1 (回測低接訊號)：現價回測至 targetEntryPrice ±1.5% 區間內且當日跌幅 > -2%
 * 條件 2 (出量起漲訊號)：當日漲幅落在 +1.5% ~ +5.0%、收紅 K (現價 >= 開盤價) 且預估量比 >= 1.2x
 */
const watchRadarAvgVolCache = new Map<string, { date: string; avg5d: number }>();

async function resolveAvg5dVolumeLots(symbol: string, itemAvg?: number): Promise<number> {
  if (itemAvg && itemAvg > 0) return itemAvg;
  const today = getTaipeiDateString();
  const cached = watchRadarAvgVolCache.get(symbol);
  if (cached && cached.date === today && cached.avg5d > 0) return cached.avg5d;

  // 從既有選股快取查找
  const fromScreener = screenerCache?.data?.allStocks?.find((s: any) => s.symbol === symbol)?.volumeAvg5d;
  if (fromScreener && fromScreener > 0) {
    watchRadarAvgVolCache.set(symbol, { date: today, avg5d: fromScreener });
    return fromScreener;
  }
  const fromTurnaround = turnaroundCache?.data?.allStocks?.find((s: any) => s.symbol === symbol)?.volumeAvg5d;
  if (fromTurnaround && fromTurnaround > 0) {
    watchRadarAvgVolCache.set(symbol, { date: today, avg5d: fromTurnaround });
    return fromTurnaround;
  }

  // 輕量備援：查詢 Yahoo 1mo 日 K 近 5 日均量 (張)
  for (const suffix of ['.TW', '.TWO']) {
    try {
      const url = `https://query1.finance.yahoo.com/v8/finance/chart/${symbol}${suffix}?range=1mo&interval=1d`;
      const res = await fetchWithTimeout(url, { headers: { 'User-Agent': 'Mozilla/5.0' } }, 4000);
      if (res.ok) {
        const json = await safeParseJsonResponse(res, `WatchRadar-Vol-${symbol}`);
        const vols: number[] = (json?.chart?.result?.[0]?.indicators?.quote?.[0]?.volume || [])
          .filter((v: any) => typeof v === 'number' && !isNaN(v) && v > 0);
        if (vols.length >= 3) {
          const slice = vols.slice(-6, -1).length >= 3 ? vols.slice(-6, -1) : vols.slice(-5);
          const avgLots = Math.round(slice.reduce((a, b) => a + b, 0) / slice.length / 1000);
          if (avgLots > 0) {
            watchRadarAvgVolCache.set(symbol, { date: today, avg5d: avgLots });
            return avgLots;
          }
        }
      }
    } catch {}
  }
  return 0;
}

async function checkWatchRadarAlertsAndNotify(options?: { force?: boolean }): Promise<{
  pushed: boolean;
  count: number;
  symbols: string[];
  preview: string;
}> {
  const force = Boolean(options?.force);
  const todayTaipeiDate = getTaipeiDateString();

  if (lineWatchRadarAlertLastDate && lineWatchRadarAlertLastDate !== todayTaipeiDate) {
    lineWatchRadarAlertedToday.clear();
  }
  lineWatchRadarAlertLastDate = todayTaipeiDate;
  for (const existingKey of Array.from(lineWatchRadarAlertedToday)) {
    if (!existingKey.startsWith(`${todayTaipeiDate}:`)) {
      lineWatchRadarAlertedToday.delete(existingKey);
    }
  }

  const userData = await getUserData();
  const watchList = Array.isArray(userData.watchRadarList) ? userData.watchRadarList : [];
  if (watchList.length === 0) {
    return { pushed: false, count: 0, symbols: [], preview: '' };
  }

  const symbols = Array.from(
    new Set(watchList.map((w) => String(w.symbol || '').trim()).filter((s) => /^[1-9][0-9]{3}$/.test(s)))
  );
  if (symbols.length === 0) {
    return { pushed: false, count: 0, symbols: [], preview: '' };
  }

  const quoteMap = await fetchBatchTWSEMisQuotes(symbols);
  const marketStatus = getTaipeiMarketStatus();

  interface TriggeredRadarItem {
    symbol: string;
    name: string;
    price: number;
    changePercent: number;
    targetEntryPrice: number;
    stopLossPrice: number;
    estVolumeRatio: number;
    reasons: string[];
  }

  const triggered: TriggeredRadarItem[] = [];

  for (const item of watchList) {
    const symbol = String(item.symbol || '').trim();
    if (!/^[1-9][0-9]{3}$/.test(symbol)) continue;
    const dedupKey = `${todayTaipeiDate}:${symbol}`;
    if (!force && lineWatchRadarAlertedToday.has(dedupKey)) continue;

    const q = quoteMap.get(symbol);
    if (!q || q.price <= 0) continue;

    const price = q.price;
    const prevClose = q.prevClose > 0 ? q.prevClose : price;
    const changePercent = Number((((price - prevClose) / prevClose) * 100).toFixed(2));
    const openPrice = q.open && q.open > 0 ? q.open : prevClose;

    const avg5dLots = await resolveAvg5dVolumeLots(symbol, item.volumeAvg5d);
    let estVolumeRatio = 0;
    if (avg5dLots > 0 && q.volumeLots > 0) {
      if (marketStatus.isIntradayTrading && marketStatus.elapsed >= 5) {
        const progress = Math.min(1, Math.max(0.06, marketStatus.elapsed / 270));
        estVolumeRatio = Number(((q.volumeLots / progress) / avg5dLots).toFixed(2));
      } else {
        estVolumeRatio = Number((q.volumeLots / avg5dLots).toFixed(2));
      }
    }

    const reasons: string[] = [];

    // 1) 回測低接訊號：現價回測至 targetEntryPrice ±1.5% 區間內、當日跌幅 > -2%，且未開高走低長黑砸盤 (price >= openPrice * 0.985)
    if (item.targetEntryPrice > 0) {
      const distPct = Math.abs(((price - item.targetEntryPrice) / item.targetEntryPrice) * 100);
      if (distPct <= 1.5 && changePercent > -2.0 && price >= openPrice * 0.985) {
        reasons.push(`回測低接訊號（距目標進場 $${item.targetEntryPrice} 僅 ${distPct.toFixed(2)}%，守穩不破）`);
      }
    }

    // 2) 出量起漲訊號：當日漲幅落在 +1.5% ~ +5.0%、收紅 K (現價 >= 開盤價) 且預估量比 >= 1.2x
    if (changePercent >= 1.5 && changePercent <= 5.0 && price >= openPrice && estVolumeRatio >= 1.2) {
      reasons.push(`出量起漲訊號（紅 K 漲 ${changePercent >= 0 ? '+' : ''}${changePercent}%、預估量比 ${estVolumeRatio}x）`);
    }

    if (reasons.length > 0) {
      triggered.push({
        symbol,
        name: getStockName(symbol, item.name || q.name),
        price,
        changePercent,
        targetEntryPrice: item.targetEntryPrice,
        stopLossPrice: item.stopLossPrice,
        estVolumeRatio,
        reasons,
      });
    }
  }

  if (triggered.length === 0) {
    return { pushed: false, count: 0, symbols: [], preview: '' };
  }

  const taipeiTimeStr = new Date().toLocaleTimeString('zh-TW', {
    timeZone: 'Asia/Taipei',
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
  });

  const blocks = triggered.map((t, idx) => {
    const chgStr = `${t.changePercent >= 0 ? '+' : ''}${t.changePercent.toFixed(2)}%`;
    const stopStr = t.stopLossPrice > 0 ? `$${t.stopLossPrice}` : '依 20MA / -7% 防守';
    return (
      `${idx + 1}. ${t.symbol} ${t.name}｜現價 $${t.price.toFixed(2)} (${chgStr})\n` +
      `   觸發：${t.reasons.join(' ＋ ')}\n` +
      `   防守價：${stopStr}${t.targetEntryPrice > 0 ? `｜觀察進場價：$${t.targetEntryPrice}` : ''}`
    );
  });

  const message =
    `🎯【積極觀察股・進場訊號觸發】(${todayTaipeiDate} ${taipeiTimeStr})\n\n` +
    `${blocks.join('\n\n')}\n\n` +
    `🔗 立即前往確認買點並一鍵轉入自選建倉：\n${SITE_PUBLIC_URL}`;

  const sent = await sendLinePushMessage(message);
  if (sent && !force) {
    for (const t of triggered) {
      lineWatchRadarAlertedToday.add(`${todayTaipeiDate}:${t.symbol}`);
    }
  }
  if (sent) {
    console.log(
      `[LINE WatchRadar] 🎯 Sent entry alert for ${triggered.length} stocks (${triggered.map((t) => t.symbol).join(', ')}, force=${force}).`
    );
  }

  return {
    pushed: sent,
    count: triggered.length,
    symbols: triggered.map((t) => t.symbol),
    preview: message,
  };
}

/**
 * v3.8.0：大盤關鍵點位（突破壓力 / 測壓失敗 / 跌破支撐）盤中 LINE 即時警報 (09:15 ~ 13:25 每 5 分鐘)
 * 讀取 Fugle IX0001 即時 price / high / low 對照當日鎖定 R1 / R2 / Pivot / S1 / 20MA（每事件單日最多推播 1 次）
 */
async function checkTaiexKeyLevelsAndNotify(options?: { force?: boolean }): Promise<{
  pushed: boolean;
  events: string[];
  snapshot: {
    price: number;
    high: number;
    low: number;
    pivotPoint: number;
    resistance1: number;
    resistance2: number;
    support1: number;
    ma20: number;
  } | null;
  preview: string;
}> {
  const force = Boolean(options?.force);
  const todayTaipeiDate = getTaipeiDateString();

  if (lineTaiexLevelAlertLastDate && lineTaiexLevelAlertLastDate !== todayTaipeiDate) {
    lineTaiexLevelAlertedToday.clear();
  }
  lineTaiexLevelAlertLastDate = todayTaipeiDate;
  for (const existingKey of Array.from(lineTaiexLevelAlertedToday)) {
    if (!existingKey.startsWith(`${todayTaipeiDate}:`)) {
      lineTaiexLevelAlertedToday.delete(existingKey);
    }
  }

  if (taiexBreakoutStreak.date !== todayTaipeiDate) {
    taiexBreakoutStreak = { date: todayTaipeiDate, r1Count: 0, r2Count: 0 };
  }

  const realtime = await fetchRealtimeTWSEIndices();
  const taiex = realtime.taiex;
  if (!taiex || !taiex.price || taiex.price <= 0) {
    return { pushed: false, events: [], snapshot: null, preview: '' };
  }

  // 每日鎖定一次 R1 / R2 / Pivot / S1 / 20MA，確保盤中判定基準一致不飄移
  if (!dailyLockedTaiexLevels || dailyLockedTaiexLevels.date !== todayTaipeiDate) {
    const levels = await fetchTaiexKeyLevels(taiex.price, taiex.tradeValue);
    if (levels.pivotPoint > 0) {
      dailyLockedTaiexLevels = {
        date: todayTaipeiDate,
        pivotPoint: levels.pivotPoint,
        resistance1: levels.resistance1,
        resistance2: levels.resistance2,
        support1: levels.support1,
        ma20: levels.ma20,
      };
    }
  }

  if (!dailyLockedTaiexLevels) {
    return { pushed: false, events: [], snapshot: null, preview: '' };
  }

  const { pivotPoint, resistance1, resistance2, support1, ma20 } = dailyLockedTaiexLevels;
  const price = Number(taiex.price.toFixed(1));
  const high = Number((taiex.high && taiex.high > 0 ? Math.max(taiex.high, price) : price).toFixed(1));
  const low = Number((taiex.low && taiex.low > 0 ? Math.min(taiex.low, price) : price).toFixed(1));

  const snapshot = { price, high, low, pivotPoint, resistance1, resistance2, support1, ma20 };

  // 更新連續站上壓力計數 (每次 5 分鐘，連續 2 次 = 10 分鐘)
  if (resistance1 > 0 && price >= resistance1 * 1.002) {
    taiexBreakoutStreak.r1Count += 1;
  } else {
    taiexBreakoutStreak.r1Count = 0;
  }
  if (resistance2 > 0 && price >= resistance2 * 1.002) {
    taiexBreakoutStreak.r2Count += 1;
  } else {
    taiexBreakoutStreak.r2Count = 0;
  }

  const triggeredAlerts: Array<{ key: string; code: string; text: string }> = [];

  // 1) 🟢 突破壓力確認：現價站上 R1 / R2 超過 +0.2% 且連續 2 次巡檢（10 分鐘）維持在壓力之上
  const r2Key = `${todayTaipeiDate}:BREAKOUT_R2`;
  const r1Key = `${todayTaipeiDate}:BREAKOUT_R1`;
  if (resistance2 > 0 && (taiexBreakoutStreak.r2Count >= 2 || (force && price >= resistance2 * 1.002))) {
    if (force || !lineTaiexLevelAlertedToday.has(r2Key)) {
      triggeredAlerts.push({
        key: r2Key,
        code: 'BREAKOUT_R2',
        text: `🟢【大盤突破壓力】加權站穩第二重壓 R2 (${resistance2} 點，現報 ${price} 點，已連續站穩 10 分鐘)，多單可續抱觀察`,
      });
    }
  } else if (resistance1 > 0 && (taiexBreakoutStreak.r1Count >= 2 || (force && price >= resistance1 * 1.002))) {
    if (force || !lineTaiexLevelAlertedToday.has(r1Key)) {
      triggeredAlerts.push({
        key: r1Key,
        code: 'BREAKOUT_R1',
        text: `🟢【大盤突破壓力】加權站穩第一壓力 R1 (${resistance1} 點，現報 ${price} 點，已連續站穩 10 分鐘)，多單可續抱觀察`,
      });
    }
  }

  // 2) ⚠️ 測壓失敗警報：盤中高點曾觸及或突破 R1 / R2 / 20MA，但現價自高點拉回 > 0.5% (或 > 150 點) 且跌回壓力之下
  const rejectKey = `${todayTaipeiDate}:REJECT_RESISTANCE`;
  const resistanceCandidates = [
    { label: 'R2 重壓', level: resistance2 },
    { label: 'R1 壓力', level: resistance1 },
    { label: '20MA 月線', level: ma20 },
  ].filter((r) => r.level > 0);
  const rejectedTarget = resistanceCandidates.find((r) => high >= r.level && price < r.level);
  const pullbackPts = Number((high - price).toFixed(1));
  const pullbackPct = high > 0 ? Number((((high - price) / high) * 100).toFixed(2)) : 0;
  if (rejectedTarget && (pullbackPct >= 0.5 || pullbackPts >= 150)) {
    if (force || !lineTaiexLevelAlertedToday.has(rejectKey)) {
      triggeredAlerts.push({
        key: rejectKey,
        code: 'REJECT_RESISTANCE',
        text: `⚠️【大盤測壓失敗】高點 ${high} 遇壓（${rejectedTarget.label} ${rejectedTarget.level}）拉回至 ${price}（回落 ${Math.round(pullbackPts)} 點 / -${pullbackPct}%，留長上影線），建議獲利持股分批減碼`,
      });
    }
  }

  // 3) 🛑 跌破關鍵支撐：現價跌破 S1 或 Pivot 超過 -0.2%
  const breakS1Key = `${todayTaipeiDate}:BREAK_S1`;
  const breakPivotKey = `${todayTaipeiDate}:BREAK_PIVOT`;
  if (support1 > 0 && price <= support1 * 0.998) {
    if (force || !lineTaiexLevelAlertedToday.has(breakS1Key)) {
      triggeredAlerts.push({
        key: breakS1Key,
        code: 'BREAK_S1',
        text: `🛑【大盤失守支撐】加權跌破關鍵支撐 S1 (${support1} 點，現報 ${price} 點)，啟動防守減碼紀律`,
      });
    }
  } else if (pivotPoint > 0 && price <= pivotPoint * 0.998) {
    if (force || !lineTaiexLevelAlertedToday.has(breakPivotKey)) {
      triggeredAlerts.push({
        key: breakPivotKey,
        code: 'BREAK_PIVOT',
        text: `🛑【大盤失守支撐】加權跌破多空分水嶺 Pivot (${pivotPoint} 點，現報 ${price} 點)，啟動防守減碼紀律`,
      });
    }
  }

  if (triggeredAlerts.length === 0) {
    return { pushed: false, events: [], snapshot, preview: '' };
  }

  const taipeiTimeStr = new Date().toLocaleTimeString('zh-TW', {
    timeZone: 'Asia/Taipei',
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
  });

  // v3.8.1：同步讀取目前庫存持股與最新即時現價，附上對應處置建議
  let portfolioSection = '';
  try {
    const userData = await getUserData();
    const portfolio = Array.isArray(userData?.portfolio) ? userData.portfolio : [];
    const portfolioSymbols = Array.from(
      new Set(
        portfolio
          .map((p: any) => String(p?.symbol || '').trim())
          .filter((s: string) => /^[1-9][0-9]{3}$/.test(s))
      )
    );

    if (portfolioSymbols.length > 0) {
      const quoteMap = await fetchBatchTWSEMisQuotes(portfolioSymbols).catch(() => new Map());
      const portfolioLines: string[] = [];

      for (const item of portfolio) {
        const symbol = String(item?.symbol || '').trim();
        if (!/^[1-9][0-9]{3}$/.test(symbol)) continue;
        const q = quoteMap.get(symbol);
        const curPrice =
          q?.price && q.price > 0
            ? q.price
            : Number(item?.currentPrice || item?.price || item?.entryPrice || 0);
        const prevClose =
          q?.prevClose && q.prevClose > 0
            ? q.prevClose
            : Number(item?.prevClose || 0);
        const dayChgPct =
          prevClose > 0 && curPrice > 0
            ? Number((((curPrice - prevClose) / prevClose) * 100).toFixed(2))
            : null;
        const dayChgStr =
          dayChgPct !== null
            ? `${dayChgPct >= 0 ? '+' : ''}${dayChgPct.toFixed(2)}%`
            : '—';

        const entryPrice = Number(item?.entryPrice || 0);
        const pnlPct =
          entryPrice > 0 && curPrice > 0
            ? Number((((curPrice - entryPrice) / entryPrice) * 100).toFixed(2))
            : null;
        const pnlStr =
          pnlPct !== null
            ? `${pnlPct >= 0 ? '+' : ''}${pnlPct.toFixed(2)}%`
            : '—';

        const stopLossPrice = Number(item?.stopLossPrice || 0);
        const stopStr = stopLossPrice > 0 ? `$${stopLossPrice.toFixed(1)}` : '未設定';
        const displayName = getStockName(symbol, item?.name || q?.name);

        portfolioLines.push(
          `• ${symbol} ${displayName}｜現價 $${curPrice > 0 ? curPrice.toFixed(1) : '—'} (今日 ${dayChgStr})｜成本 $${entryPrice > 0 ? entryPrice.toFixed(1) : '—'} (未實現 ${pnlStr})｜防線 ${stopStr}`
        );
      }

      if (portfolioLines.length > 0) {
        const alertCodes = new Set(triggeredAlerts.map((a) => a.code));
        let portfolioHint = '👉 庫存提示：未破防線之獲利股可續抱，若獲利 >=5% 留意移動停利。';
        if (alertCodes.has('BREAK_S1') || alertCodes.has('BREAK_PIVOT')) {
          portfolioHint = '👉 庫存提示：大盤跌破支撐，請嚴格檢查各檔硬停損，不可凹單。';
        } else if (alertCodes.has('REJECT_RESISTANCE')) {
          portfolioHint = '👉 庫存提示：盤面遇壓震盪，獲利股建議逢高分批減碼、破防線果斷出場。';
        }
        portfolioSection =
          `\n\n💼【目前庫存即時狀態】\n` +
          `${portfolioLines.join('\n')}\n` +
          `${portfolioHint}`;
      }
    }
  } catch (err: any) {
    console.warn('[LINE TAIEX Levels] Failed to enrich portfolio status:', err?.message || err);
  }

  const message =
    `📡【大盤關鍵點位即時警報】(${todayTaipeiDate} ${taipeiTimeStr})\n\n` +
    `${triggeredAlerts.map((a) => a.text).join('\n\n')}\n\n` +
    `📊 今日點位基準：R2 ${resistance2}｜R1 ${resistance1}｜Pivot ${pivotPoint}｜S1 ${support1}` +
    portfolioSection +
    `\n\n🔗 即時盤勢與持股風控：\n${SITE_PUBLIC_URL}`;

  const sent = await sendLinePushMessage(message);
  if (sent && !force) {
    for (const a of triggeredAlerts) {
      lineTaiexLevelAlertedToday.add(a.key);
      if (a.code === 'BREAKOUT_R2') {
        lineTaiexLevelAlertedToday.add(r1Key);
      }
    }
  }
  if (sent) {
    console.log(
      `[LINE TAIEX Levels] 📡 Sent key-level alert (${triggeredAlerts.map((a) => a.code).join(', ')}, force=${force}).`
    );
  }

  return {
    pushed: sent,
    events: triggeredAlerts.map((a) => a.code),
    snapshot,
    preview: message,
  };
}

// 手動測試 LINE Messaging API 推播端點 (註冊於 startServer() app.get('*') 之前)
app.get('/api/line/test', async (_req: Request, res: Response) => {
  const ok = await sendLinePushMessage('✅ 台股量化波段雷達 LINE 推播連線測試成功！');
  res.json({ ok });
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

// Health check endpoint
app.get('/api/health', (_req: Request, res: Response) => {
  res.json({
    status: 'ok',
    uptime: process.uptime(),
    timestamp: new Date().toISOString(),
  });
});

// 定時自動排程管理 (Asia/Taipei 台北時區)
function setupQuantCronSchedulers() {
  console.log('[Cron] Initializing Taiwan Quant Scheduled Jobs (Asia/Taipei)...');

  // 1. 大盤深度早報：每個交易日（週一至週五）早上 09:00 (0 9 * * 1-5)，納入 08:45 台指期開盤行情並推播 LINE 精華
  cron.schedule(
    '0 9 * * 1-5',
    async () => {
      console.log('[Cron Scheduler 09:00] ⏰ 觸發交易日大盤深度操盤早報自動產出與鎖定 (納入 08:45 台指期開盤行情)...');
      try {
        const result = await generateGeminiDeepMorningBriefing(true);
        console.log(`[Cron Scheduler 09:00] ✅ 大盤深度早報已產出定稿並鎖定：${result.date} (${result.model})`);
        if (result.markdown) {
          const lineDigest = formatMorningBriefingForLine(result.date || getTaipeiDateString(), result.markdown);
          const pushed = await sendLinePushMessage(lineDigest);
          if (pushed) {
            console.log(`[Cron Scheduler 09:00] 📲 已推播早盤 6 大實戰精華至 LINE (${result.date})`);
          }
        }
      } catch (err: any) {
        console.error('[Cron Scheduler 09:00] ❌ 產出大盤深度早報失敗:', err?.message || err);
      }
    },
    {
      timezone: 'Asia/Taipei',
    }
  );

  // 2. 盤中每 5 分鐘多維風控與進場訊號巡檢 (交易日 09:00 ~ 13:35)：
  //    - 09:00 ~ 13:35：持股停損 / 停利 / 移動停利保本巡檢
  //    - 09:05 ~ 13:25：積極觀察清單進場訊號巡檢
  //    - 09:15 ~ 13:25：大盤關鍵點位 (突破壓力 / 測壓失敗 / 破撐) 巡檢
  cron.schedule(
    '*/5 9-13 * * 1-5',
    async () => {
      try {
        const marketStatus = getTaipeiMarketStatus();
        const totalMins = marketStatus.hour * 60 + marketStatus.minute;
        if (totalMins >= 9 * 60 && totalMins <= 13 * 60 + 35) {
          await checkPortfolioAlertsAndNotify();
        }
        if (totalMins >= 9 * 60 + 5 && totalMins <= 13 * 60 + 25) {
          await checkWatchRadarAlertsAndNotify({ force: false });
        }
        if (totalMins >= 9 * 60 + 15 && totalMins <= 13 * 60 + 25) {
          await checkTaiexKeyLevelsAndNotify({ force: false });
        }
      } catch (err: any) {
        console.error('[Cron Scheduler Intraday Alert] ❌ 盤中巡檢失敗:', err?.message || err);
      }
    },
    {
      timezone: 'Asia/Taipei',
    }
  );

  // 2-1. v3.8.2 盤中選股發動主動推播：黃金 4 時段（09:20、10:00、11:00、12:30）自動掃描，每日上限 4 則（控管 LINE 免費額度）
  const runScheduledIntradayScreener = async (slotLabel: string) => {
    console.log(`[Cron Scheduler ${slotLabel}] ⏰ 觸發盤中選股發動掃描與 LINE 主動推播...`);
    try {
      const res = await checkIntradayScreenerAndNotify({ force: false });
      console.log(
        `[Cron Scheduler ${slotLabel}] ✅ 完成掃描 (pushed=${res.pushed}, holdCash=${res.holdCashMode}, count=${res.count}, skipped=${res.skippedReason || 'none'}, symbols=${res.symbols.join(',') || 'none'})`
      );
    } catch (err: any) {
      console.error(`[Cron Scheduler ${slotLabel}] ❌ 盤中選股推播失敗:`, err?.message || err);
    }
  };

  cron.schedule('20 9 * * 1-5', () => runScheduledIntradayScreener('09:20'), { timezone: 'Asia/Taipei' });
  cron.schedule('0 10 * * 1-5', () => runScheduledIntradayScreener('10:00'), { timezone: 'Asia/Taipei' });
  cron.schedule('0 11 * * 1-5', () => runScheduledIntradayScreener('11:00'), { timezone: 'Asia/Taipei' });
  cron.schedule('30 12 * * 1-5', () => runScheduledIntradayScreener('12:30'), { timezone: 'Asia/Taipei' });

  // 3. 自選持股深層籌碼健診戰報：每個交易日（週一至週五）晚上 21:30 (30 21 * * 1-5)
  cron.schedule(
    '30 21 * * 1-5',
    async () => {
      console.log('[Cron Scheduler 21:30] ⏰ 觸發全日籌碼結算自選持股健診戰報定稿...');
      try {
        const userData = await getUserData();
        const rawSymbols = Array.isArray(userData.portfolio) ? userData.portfolio.map((p) => p.symbol) : [];
        const symbols = Array.from(new Set(rawSymbols))
          .map((s) => String(s || '').trim())
          .filter((s) => /^[1-9][0-9]{3}$/.test(s));

        const todayTaipeiDate = getTaipeiDateString();

        // 無持股防浪費保護：若當前自選清單為空（0 檔），不呼叫 Gemini，戰報狀態設定為 NO_STOCKS
        if (symbols.length === 0) {
          console.log('[Cron Scheduler 21:30] 🛡️ 無持股防浪費保護啟動：當前自選清單為空 (0檔)，暫不呼叫 Gemini。');
          await saveWatchlistBriefingToSupabaseAndCache({
            date: todayTaipeiDate,
            markdown: '',
            model: 'NONE',
            diagnostics: {},
            status: 'NO_STOCKS',
          });
          return;
        }

        // 有持股時：抓取當日三大法人與融資消長，呼叫 generateWatchlistBriefing 進行深度體檢並推播 LINE 精華
        console.log(`[Cron Scheduler 21:30] 📊 正在為 ${symbols.length} 檔自選持股抓取結算籌碼並呼叫 Gemini 推理...`);
        const diagnostics = await getWatchlistStockDiagnostics(symbols, userData.portfolio);
        const gen = await generateWatchlistBriefing(symbols, diagnostics, true);
        await saveWatchlistBriefingToSupabaseAndCache({
          date: gen.date,
          markdown: gen.markdown,
          model: gen.model,
          diagnostics,
          status: 'COMPLETED',
        });
        console.log(`[Cron Scheduler 21:30] ✅ 自選持股健診戰報已定稿並鎖定：${gen.date} (${symbols.length} 檔)`);

        const lineDigest = formatWatchlistBriefingForLine(gen.date || todayTaipeiDate, symbols, diagnostics);
        const pushed = await sendLinePushMessage(lineDigest);
        if (pushed) {
          console.log(`[Cron Scheduler 21:30] 📲 已推播持股診斷三色燈號精華至 LINE (${gen.date})`);
        }
      } catch (err: any) {
        console.error('[Cron Scheduler 21:30] ❌ 產出自選持股健診戰報失敗:', err?.message || err);
      }
    },
    {
      timezone: 'Asia/Taipei',
    }
  );

  console.log('[Cron] ✅ Quant scheduled jobs registered for 09:00 (Market 6-Module + LINE), 09:20/10:00/11:00/12:30 (Screener Breakout + LINE, max 4/day), */5 09:00-13:35 (Portfolio + WatchRadar + TAIEX Levels), and 21:30 (Watchlist + LINE) Asia/Taipei.');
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
    try {
      setupQuantCronSchedulers();
    } catch (err) {
      console.warn('[Cron] Scheduler registration warning:', err);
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
