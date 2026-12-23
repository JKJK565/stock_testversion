import 'dotenv/config';
import fs from 'fs';
import path from 'path';
import {
  getUserData,
  saveMarketBriefingToSupabase,
  watchlistBriefingDiskCache,
  saveWatchlistBriefingDiskCache,
  type WatchlistStockDiagnostic,
  type WatchRadarItem,
} from './storage';
import {
  getMarketOverview,
  fetchTWSEInstitutionalSummary,
  fetchTwdExchangeRate,
  fetchMarketMarginOverview,
  fetchTaiexKeyLevels,
  fetchTaifexForeignNetOI,
} from './marketData';
import {
  fetchSectorCapitalFlow,
  formatSectorFlowText,
  type SectorCapitalFlowResult,
} from './sectorFlow';

const FINMIND_TOKEN = process.env.FINMIND_TOKEN || '';

// -------------------------------------------------------------------------
// 依賴注入介面 (避免與 server.ts 產生循環引用)
// -------------------------------------------------------------------------
export interface BriefingDeps {
  getTaipeiDateString: (d?: Date) => string;
  getTaipeiWeekday: (d?: Date) => string;
  getTaipeiMarketStatus: () => {
    dateString: string;
    timeString: string;
    isWeekday: boolean;
    timeInMinutes: number;
    isIntradayTrading: boolean;
    elapsed: number;
    [key: string]: any;
  };
  getLatestSettledTradingDate: () => string;
  getUpcomingTxSettlementDate: (taipeiDateStr: string) => { dateStr: string; label: string; daysAway?: number };
  getSecondsUntilMidnightTaipei: () => number;
  getStockName: (code: string, fallback?: string) => string;
  isBlacklistedStock: (code: string, rawName?: string) => boolean;
  getStockIndustryTheme: (code: string, rawName?: string) => { industryTheme: string; isPriorityWhiteList: boolean };
  fetchWithTimeout: (
    url: string,
    options?: RequestInit,
    timeoutMs?: number
  ) => Promise<globalThis.Response>;
  safeParseJsonResponse: <T = any>(
    res: globalThis.Response,
    endpointLabel?: string
  ) => Promise<T | null>;
  fetchDayInstitutional: (
    dateStr: string
  ) => Promise<Map<string, { trustNetLots: number; foreignNetLots: number | null; [key: string]: any }>>;
  fetchBatchTWSEMisQuotes: (symbols: string[]) => Promise<Map<string, any>>;
  fetchAllMarketLatestRevenue: () => Promise<Array<{ code: string; revenueYoY?: number | null; [key: string]: any }>>;
  getStockHistoricalKlines: (
    code: string,
    todayTaipeiDate: string
  ) => Promise<{ opens?: number[]; closes: number[]; highs?: number[]; lows?: number[]; volumes: number[]; lastDataDate?: string } | null>;
  calculateMovingAverage: (
    history: number[],
    period: number,
    curPrice: number,
    isIntraday: boolean,
    lastDataDate?: string,
    todayDate?: string
  ) => number;
  estimateIntradayVolume: (curVolumeLots: number, elapsedMinutes: number) => number;
  getTurnaroundCachedRevenueYoY: (symbol: string) => number | null | undefined;
  fetchDispositionStockMap: () => Promise<Map<string, { symbol: string; period: string; reason: string }>>;
}

let briefingDeps: BriefingDeps | null = null;

export function registerBriefingDeps(deps: BriefingDeps) {
  briefingDeps = deps;
}

function getDeps(): BriefingDeps {
  if (!briefingDeps) {
    throw new Error('[briefing] Dependencies not registered. Call registerBriefingDeps() on server startup.');
  }
  return briefingDeps;
}

// -------------------------------------------------------------------------
// Lazy-initialize Google GenAI Client
// -------------------------------------------------------------------------
let aiClientPromise: Promise<any> | null = null;
export async function getAiClient() {
  if (!aiClientPromise) {
    aiClientPromise = import('@google/genai').then(({ GoogleGenAI }) => new GoogleGenAI());
  }
  return aiClientPromise;
}

// -------------------------------------------------------------------------
// 早報與自選持股健診戰報型別與快取
// -------------------------------------------------------------------------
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
  isPast855?: boolean;
  isPast900?: boolean;
  source?: string;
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

export interface EveningMarketChipsSummary {
  taiexPrice: number;
  taiexChange: number;
  taiexChangePercent: number;
  volumeRatio5d: number | null;
  totalNetTwdBillion: number;
  foreignNetTwdBillion: number;
  trustNetTwdBillion: number;
  dealerNetTwdBillion: number;
  foreignFuturesNetOI: number | null;
  foreignFuturesDailyChange: number | null;
  foreignFuturesDate?: string;
  marginTotalBillion: number;
  marginTotalLots: number;
  marginChangeBillion: number;
  marginMaintenanceRatio: number | null;
  isMarketNotStabilized: boolean;
  isBearMarketBrake: boolean;
}

export interface EveningTomorrowWatchItem {
  symbol: string;
  name: string;
  source: 'WATCH_RADAR' | 'MOMENTUM' | 'TURNAROUND';
  tag: string;
  price?: number;
  targetEntryPrice?: number;
  stopLossPrice?: number;
  score?: number;
  note?: string;
  dispositionPeriod?: string;
}

export interface EveningBriefingContext {
  dateStr: string;
  marketSummary: EveningMarketChipsSummary;
  tomorrowWatchTop3: EveningTomorrowWatchItem[];
  portfolioSymbols: string[];
  diagnostics: Record<string, WatchlistStockDiagnostic>;
  officialDispositions?: Record<string, { period: string; reason: string }>;
}

// Daily Persistent Morning Briefing Cache
export interface DailyMorningBriefingCache {
  date: string; // YYYY-MM-DD in Asia/Taipei
  data: MorningBriefingResponse;
}

export const BRIEFING_CACHE_FILE = path.join(process.cwd(), '.daily_morning_briefing_cache.json');
export let dailyMorningBriefingCache: DailyMorningBriefingCache | null = null;

export function setDailyMorningBriefingCache(date: string, data: MorningBriefingResponse): void {
  dailyMorningBriefingCache = { date, data };
  try {
    fs.writeFileSync(BRIEFING_CACHE_FILE, JSON.stringify(dailyMorningBriefingCache, null, 2), 'utf-8');
  } catch (e) {
    console.warn('Error saving briefing disk cache:', e);
  }
}

// 7. Gemini AI-Powered Deep Morning Briefing Generator with Daily Persistent Cache
export function getCachedMorningBriefing(todayTaipeiDate: string): MorningBriefingResponse | null {
  const { getSecondsUntilMidnightTaipei } = getDeps();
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

export interface InstitutionalPickItem {
  code: string;
  name: string;
  lots: number;
  netAmountBillion: number | null;
  industry: string;
}

/**
 * 輔助 4：昨日三大法人重押前 5 名個股及主流板塊題材 (v5.6.4 改以淨買超金額億元優先排序，避免低價股張數失真)
 */
export async function fetchTopInstitutionalPicks(
  settledDate: string,
  closePriceMap?: Map<string, number> | null,
  prefetchedInstMap?: Map<string, { trustNetLots: number; foreignNetLots: number | null; [key: string]: any }> | null
): Promise<{
  topTrustBuys: InstitutionalPickItem[];
  topForeignBuys: InstitutionalPickItem[];
  focusThemes: string[];
}> {
  const { fetchDayInstitutional, getStockName, isBlacklistedStock, getStockIndustryTheme } = getDeps();
  const trustList: InstitutionalPickItem[] = [];
  const foreignList: InstitutionalPickItem[] = [];

  const calcNetAmountBillion = (lots: number, code: string): number | null => {
    const closePrice = closePriceMap?.get(code);
    if (typeof closePrice === 'number' && Number.isFinite(closePrice) && closePrice > 0) {
      return Number(((lots * 1000 * closePrice) / 1e8).toFixed(2));
    }
    return null;
  };

  try {
    const instMap = prefetchedInstMap ?? (await fetchDayInstitutional(settledDate));
    for (const [code, item] of instMap.entries()) {
      if (!/^[1-9][0-9]{3}$/.test(code)) continue;
      const name = getStockName(code);
      if (isBlacklistedStock(code, name)) continue;
      const { industryTheme } = getStockIndustryTheme(code, name);

      if (item.trustNetLots > 0) {
        trustList.push({
          code,
          name,
          lots: item.trustNetLots,
          netAmountBillion: calcNetAmountBillion(item.trustNetLots, code),
          industry: industryTheme,
        });
      }
      if (item.foreignNetLots !== null && item.foreignNetLots > 0) {
        foreignList.push({
          code,
          name,
          lots: item.foreignNetLots,
          netAmountBillion: calcNetAmountBillion(item.foreignNetLots, code),
          industry: industryTheme,
        });
      }
    }
  } catch (e: any) {
    console.warn('[TopInstitutional] Failed to extract top picks:', e?.message || e);
  }

  const sortByNetAmountThenLots = (a: InstitutionalPickItem, b: InstitutionalPickItem): number => {
    const aHasAmt = a.netAmountBillion !== null;
    const bHasAmt = b.netAmountBillion !== null;
    if (aHasAmt && bHasAmt) {
      if (b.netAmountBillion! !== a.netAmountBillion!) {
        return b.netAmountBillion! - a.netAmountBillion!;
      }
      return b.lots - a.lots;
    }
    if (aHasAmt && !bHasAmt) return -1;
    if (!aHasAmt && bHasAmt) return 1;
    return b.lots - a.lots;
  };

  trustList.sort(sortByNetAmountThenLots);
  foreignList.sort(sortByNetAmountThenLots);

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

export interface FetchIndustryNewsOptions {
  isMonday?: boolean;
  dynamicQueries?: string[];
}

export function buildIndustryNewsUrls(options?: FetchIndustryNewsOptions): string[] {
  const windowTag = options?.isMonday ? 'when:3d' : 'when:1d';
  const urls = [
    `https://news.google.com/rss/search?q=${encodeURIComponent(`美股 (晶片 OR 出口管制 OR 川普 OR 輝達 OR 降評 OR 油價 OR 中東 OR PCE OR CPI OR 聯準會) ${windowTag}`)}&hl=zh-TW&gl=TW&ceid=TW:zh-Hant`,
    `https://news.google.com/rss/search?q=${encodeURIComponent('US stocks (Nvidia OR chip export OR downgrade OR oil OR Middle East OR PCE OR CPI OR Fed) when:1d')}&hl=en-US&gl=US&ceid=US:en`,
    `https://news.google.com/rss/search?q=${encodeURIComponent(`台股 外資 目標價 OR 評等 OR 記憶體 OR 半導體 ${windowTag}`)}&hl=zh-TW&gl=TW&ceid=TW:zh-Hant`,
    `https://news.google.com/rss/search?q=${encodeURIComponent(`台股 重大訊息 OR 營收 OR 法說會 OR AI伺服器 ${windowTag}`)}&hl=zh-TW&gl=TW&ceid=TW:zh-Hant`,
    `https://news.google.com/rss/search?q=${encodeURIComponent('本週財經行事曆 OR 財報 OR FOMC OR 零售銷售 when:3d')}&hl=zh-TW&gl=TW&ceid=TW:zh-Hant`,
    `https://news.google.com/rss/search?q=${encodeURIComponent(`美股 科技巨頭 OR 量子電腦 OR 比特幣 OR BTC OR 資安 OR 聯準會 ${windowTag}`)}&hl=zh-TW&gl=TW&ceid=TW:zh-Hant`,
    `https://news.google.com/rss/search?q=${encodeURIComponent(`台股 PCB OR 低軌衛星 OR 機器人 OR CPO OR 資安 OR 散熱 OR 網通 OR 光通訊 OR 後量子 OR PQC ${windowTag}`)}&hl=zh-TW&gl=TW&ceid=TW:zh-Hant`,
  ];

  // v5.6.4 依異常吸金族群代表股動態附加最多 2 組 Google News RSS 查詢
  const extraQueries = Array.isArray(options?.dynamicQueries)
    ? options!.dynamicQueries
        .map((q) => String(q || '').trim())
        .filter(Boolean)
        .slice(0, 2)
    : [];

  for (const rawQ of extraQueries) {
    const queryWithWindow = /\bwhen:\d+[dh]\b/i.test(rawQ) ? rawQ : `${rawQ} ${windowTag}`;
    urls.push(
      `https://news.google.com/rss/search?q=${encodeURIComponent(queryWithWindow)}&hl=zh-TW&gl=TW&ceid=TW:zh-Hant`
    );
  }

  urls.push(
    'https://tw.stock.yahoo.com/rss?category=tw-market',
    'https://tw.news.yahoo.com/rss/finance'
  );

  return urls;
}

/**
 * 輔助 5：抓取台美產業重大訊息、外資評等與異常吸金族群動態反查新聞 (Google News 台灣繁體 RSS，週一自動放寬 when:3d)
 */
export async function fetchLatestIndustryNews(options?: FetchIndustryNewsOptions): Promise<string[]> {
  const { fetchWithTimeout } = getDeps();
  const urls = buildIndustryNewsUrls(options);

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
              const cleaned = title
                .replace(/\s+[-–—|｜]\s*[^-–—|｜]{2,28}$/u, '')
                .split(' - ')[0]
                .trim();
              const key = cleaned.toLowerCase();
              if (cleaned.length >= 8 && !seenTitles.has(key)) {
                seenTitles.add(key);
                perUrlItems[idx].push(cleaned);
              }
            }
          }
        }
      } catch (e: any) {
        console.warn('[IndustryNews] RSS fetch failed:', e?.message || e);
      }
    })
  );

  // 交錯輪詢各來源標題，確保「本週財經行事曆 / 財報 / FOMC / 動態吸金族群」與產業新聞均能進入清單
  const newsList: string[] = [];
  const maxPerFeed = 5;
  for (let i = 0; i < maxPerFeed; i++) {
    for (let u = 0; u < perUrlItems.length; u++) {
      if (perUrlItems[u][i]) {
        newsList.push(perUrlItems[u][i]);
      }
    }
  }

  return newsList.slice(0, 28);
}

export async function generateGeminiDeepMorningBriefing(force: boolean = false): Promise<MorningBriefingResponse> {
  const {
    getTaipeiDateString,
    getTaipeiWeekday,
    getUpcomingTxSettlementDate,
    getLatestSettledTradingDate,
    getSecondsUntilMidnightTaipei,
    fetchDayInstitutional,
  } = getDeps();

  const todayTaipeiDate = getTaipeiDateString();
  const todayWeekday = getTaipeiWeekday();
  const isMonday = todayWeekday === '週一';
  const rawTxSettlement = getUpcomingTxSettlementDate(todayTaipeiDate);
  const parseUtcDayMs = (isoDate: string): number => {
    const [y, m, d] = String(isoDate || '').split('-').map((n) => parseInt(n, 10));
    if (!y || !m || !d) return NaN;
    return Date.UTC(y, m - 1, d);
  };
  const computedTxDaysAway = (() => {
    if (typeof rawTxSettlement.daysAway === 'number' && !isNaN(rawTxSettlement.daysAway) && rawTxSettlement.daysAway >= 0) {
      return rawTxSettlement.daysAway;
    }
    const todayMs = parseUtcDayMs(todayTaipeiDate);
    const settleMs = parseUtcDayMs(rawTxSettlement.dateStr);
    if (Number.isFinite(todayMs) && Number.isFinite(settleMs)) {
      return Math.max(0, Math.round((settleMs - todayMs) / (24 * 60 * 60 * 1000)));
    }
    return 999;
  })();
  const txSettlement = {
    ...rawTxSettlement,
    daysAway: computedTxDaysAway,
    mmdd: rawTxSettlement.dateStr ? rawTxSettlement.dateStr.slice(5).replace('-', '/') : rawTxSettlement.label,
    isWithinNext7Days: computedTxDaysAway <= 7,
  };
  const settledDate = getLatestSettledTradingDate();

  // Check cache first if not forced
  if (!force) {
    const cached = getCachedMorningBriefing(todayTaipeiDate);
    if (cached) {
      return cached;
    }
  }

  // 1. 第一波並行：全市場數據、籌碼明細 rawInstMap（單次抓取共用）、外資期貨未平倉（單一失敗自動降級）
  const [market, inst, twdFx, marginData, rawInstMap, foreignFuturesOI] = await Promise.all([
    getMarketOverview(force).catch((err: any) => {
      console.warn('[MorningBriefing] getMarketOverview failed, using safe fallback:', err?.message || err);
      return {
        taiex: null,
        tpex: null,
        wtx: null,
        usIndices: { dow: null, nasdaq: null, sox: null, tsm: null, vix: null, tnx: null, btc: null },
        morningReport: null,
        marketRegime: undefined,
        timestamp: new Date().toISOString(),
      };
    }),
    fetchTWSEInstitutionalSummary().catch((err: any) => {
      console.warn('[MorningBriefing] fetchTWSEInstitutionalSummary failed, using safe fallback:', err?.message || err);
      return {
        trustNetTwdBillion: 0,
        foreignNetTwdBillion: 0,
        dealerNetTwdBillion: 0,
        totalNetTwdBillion: 0,
        date: settledDate,
      };
    }),
    fetchTwdExchangeRate().catch((err: any) => {
      console.warn('[MorningBriefing] fetchTwdExchangeRate failed, using safe fallback:', err?.message || err);
      return { rate: 0, prevClose: 0, change: 0, changePct: 0, status: '持平' as const };
    }),
    fetchMarketMarginOverview(settledDate).catch((err: any) => {
      console.warn('[MorningBriefing] fetchMarketMarginOverview failed, using safe fallback:', err?.message || err);
      return {
        marginChangeBillion: 0,
        marginTotalBillion: 0,
        marginChangeLots: 0,
        marginTotalLots: 0,
        marginMaintenanceRatio: null,
        marginMaintenanceDate: undefined,
      };
    }),
    fetchDayInstitutional(settledDate).catch((err: any) => {
      console.warn('[MorningBriefing] fetchDayInstitutional failed, using empty map:', err?.message || err);
      return new Map<string, { trustNetLots: number; foreignNetLots: number | null; [key: string]: any }>();
    }),
    fetchTaifexForeignNetOI(force).catch((err: any) => {
      console.warn('[MorningBriefing] fetchTaifexForeignNetOI failed, using safe fallback:', err?.message || err);
      return null;
    }),
  ]);

  // 2. 第二波：以共用 rawInstMap 計算族群資金流向與成交金額異常放大，同時取得 closePriceMap
  const sectorFlow: SectorCapitalFlowResult = await fetchSectorCapitalFlow(settledDate, rawInstMap).catch(
    (err: any) => {
      console.warn('[MorningBriefing] fetchSectorCapitalFlow failed, using empty fallback:', err?.message || err);
      return {
        asOfDate: settledDate,
        totalMarketValueBillion: 0,
        marketTurnoverChangePct: null,
        baselineDaysCount: 0,
        allSectors: [],
        inflowSectors: [],
        outflowSectors: [],
        closePriceMap: new Map<string, number>(),
      };
    }
  );

  // 由前 2 大異常吸金族群之代表股組出動態新聞反查關鍵字
  const dynamicQueries: string[] = [];
  for (const inflow of sectorFlow.inflowSectors.slice(0, 2)) {
    const names = inflow.topStocks
      .slice(0, 3)
      .map((st) => String(st.name || '').trim())
      .filter(Boolean);
    if (names.length >= 2) {
      dynamicQueries.push(`台股 (${names.join(' OR ')}) 漲停 OR 法說 OR 營收`);
    } else if (names.length === 1) {
      dynamicQueries.push(`台股 ${names[0]} 漲停 OR 法說 OR 營收`);
    }
  }

  // 3. 第三波並行：以 closePriceMap + rawInstMap 產出淨買超金額排行，並抓取週一放寬/動態反查新聞
  const [topPicks, industryNews] = await Promise.all([
    fetchTopInstitutionalPicks(settledDate, sectorFlow.closePriceMap, rawInstMap).catch((err: any) => {
      console.warn('[MorningBriefing] fetchTopInstitutionalPicks failed, using safe fallback:', err?.message || err);
      return { topTrustBuys: [], topForeignBuys: [], focusThemes: [] };
    }),
    fetchLatestIndustryNews({ isMonday, dynamicQueries }).catch((err: any) => {
      console.warn('[MorningBriefing] fetchLatestIndustryNews failed, using safe fallback:', err?.message || err);
      return [] as string[];
    }),
  ]);

  const fallbackBasePrice = market.taiex?.price && market.taiex.price > 0 ? Number(market.taiex.price.toFixed(1)) : 0;
  const levels = await fetchTaiexKeyLevels(market.taiex?.price, market.taiex?.tradeValue).catch((err: any) => {
    console.warn('[MorningBriefing] fetchTaiexKeyLevels failed, using safe fallback:', err?.message || err);
    return {
      ma5: fallbackBasePrice,
      prevMa5: fallbackBasePrice,
      ma10: fallbackBasePrice,
      ma20: fallbackBasePrice,
      prevMa20: fallbackBasePrice,
      ma60: fallbackBasePrice,
      ma240: fallbackBasePrice,
      maxVolBar20d: null,
      kd9: { k: 50, d: 50, prevK: 50, prevD: 50, isKdGoldenCrossLow: false },
      prevHigh: fallbackBasePrice,
      prevLow: fallbackBasePrice,
      prevClose: fallbackBasePrice,
      latestClose: fallbackBasePrice,
      latestVolume: 0,
      avg5dVolume: 0,
      volumeRatio5d: null,
      latestChangePct: 0,
      pivotPoint: fallbackBasePrice,
      resistance1: fallbackBasePrice,
      resistance2: fallbackBasePrice,
      support1: fallbackBasePrice,
    };
  });

  const taiexPrice = market.taiex?.price || levels.latestClose || 0;
  const taiexChangePct = market.taiex?.changePercent ?? levels.latestChangePct ?? 0;
  const hasValidWtx = typeof market.wtx?.price === 'number' && market.wtx.price > 0;
  const wtxPrice = hasValidWtx ? market.wtx!.price : null;
  const basis = hasValidWtx && taiexPrice > 0 ? Number((wtxPrice! - taiexPrice).toFixed(1)) : null;
  const basisText =
    basis === null
      ? '台指期即時報價暫未取得'
      : basis < 0
      ? `逆價差 ${Math.abs(basis)} 點`
      : basis > 0
      ? `正價差 ${basis} 點`
      : '平價差';
  const wtxPromptLine = hasValidWtx
    ? `${wtxPrice} 點 (${(market.wtx?.change ?? 0) > 0 ? '+' : ''}${market.wtx?.change ?? 0} 點, ${(market.wtx?.changePercent ?? 0) > 0 ? '+' : ''}${market.wtx?.changePercent ?? 0}%)，與現貨呈【${basisText}】`
    : '台指期即時報價暫未取得';
  const wtxFallbackClause = hasValidWtx
    ? `08:45 台指期報 ${wtxPrice} 點，與現貨呈【${basisText}】`
    : '08:45 台指期即時報價暫未取得';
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

  const formatPickMetric = (s: InstitutionalPickItem): string =>
    s.netAmountBillion !== null
      ? `+${s.netAmountBillion.toFixed(2)}億 / +${s.lots.toLocaleString()}張`
      : `+${s.lots.toLocaleString()}張`;

  const topTrustStr = topPicks.topTrustBuys.length > 0
    ? topPicks.topTrustBuys.slice(0, 3).map((s, i) => `${i + 1}. ${s.name} (${s.code}) ${formatPickMetric(s)} [${s.industry}]`).join('\n')
    : '（官方籌碼明細暫未取得，請勿編造個股）';

  const topForeignStr = topPicks.topForeignBuys.length > 0
    ? topPicks.topForeignBuys.slice(0, 3).map((s, i) => `${i + 1}. ${s.name} (${s.code}) ${formatPickMetric(s)} [${s.industry}]`).join('\n')
    : '（官方籌碼明細暫未取得，請勿編造個股）';

  const focusThemesStr = topPicks.focusThemes.length > 0
    ? topPicks.focusThemes.join('、')
    : '（官方盤後主流族群暫未取得）';

  const sectorFlowText = formatSectorFlowText(sectorFlow);

  const industryNewsStr = industryNews.length > 0
    ? industryNews.slice(0, 18).map((n, i) => `${i + 1}. ${n}`).join('\n')
    : '（過去 24 小時新聞暫未取得，請勿憑空編造新聞事件）';

  const twdFxPromptText =
    twdFx.rate > 0
      ? `${twdFx.rate} (${twdFx.status} ${Math.abs(twdFx.changePct)}%)`
      : '即時匯率暫無法取得';

  // v4.3.0 跨市場風險指標（外資台指期未平倉、VIX、美債 10 年殖利率、BTC 警示）與大盤中線防線（年線 240MA、近 20 日爆量 K、日 KD）
  const vix = market.usIndices.vix;
  const tnx = market.usIndices.tnx;
  const btc = market.usIndices.btc;
  const isVixHighRisk = Boolean(vix && (vix.price >= 25 || vix.changePercent >= 15));
  const vixPromptText = vix
    ? `${vix.price} (${vix.changePercent >= 0 ? '+' : ''}${vix.changePercent}%)${isVixHighRisk ? ' 🚨【高風險防守警戒：VIX ≥ 25 或單日飆漲 ≥ +15%】' : '（常態區間）'}`
    : '暫無法取得';
  const tnxPromptText = tnx
    ? `${tnx.price}% (${tnx.change >= 0 ? '+' : ''}${tnx.change})`
    : '暫無法取得';
  const isBtcExtreme = Boolean(btc && Math.abs(btc.changePercent) >= 5);
  const btcAlertLine = isBtcExtreme && btc
    ? `🚨【跨市場 Risk-Off / 流動性劇烈波動警示】BTC-USD 24h 劇烈波動 ${btc.changePercent >= 0 ? '+' : ''}${btc.changePercent}%（現價 $${btc.price.toLocaleString()}），須嚴防全球風險資產與亞股開盤流動性外溢衝擊！`
    : btc
    ? `BTC-USD 報 $${btc.price.toLocaleString()} (${btc.changePercent >= 0 ? '+' : ''}${btc.changePercent}%，未達 ±5% 劇烈波動門檻，屬常態無須過度干擾)`
    : 'BTC-USD 暫無極端波動警示';

  const foreignFuturesOIText = foreignFuturesOI
    ? `${foreignFuturesOI.netOI >= 0 ? '+' : ''}${foreignFuturesOI.netOI.toLocaleString()} 口（單日 ${foreignFuturesOI.dailyChange >= 0 ? '+' : ''}${foreignFuturesOI.dailyChange.toLocaleString()} 口，資料日 ${foreignFuturesOI.date}；${foreignFuturesOI.netOI <= -30000 ? '空單避險水位偏高，須防現貨買超但期貨壓盤' : foreignFuturesOI.netOI < 0 ? '偏空避險淨空單結構' : '淨多單偏多部位'}）`
    : '暫無 FinMind 外資期貨直連值（請結合現貨買賣超與 08:45 正逆價差研判）';

  const maxVolBarText = levels.maxVolBar20d
    ? `${levels.maxVolBar20d.date}（收盤 ${levels.maxVolBar20d.close} 點／低點 ${levels.maxVolBar20d.low} 點）`
    : '暫無近 20 日量能分布資料';

  const taiexKdText = `K=${levels.kd9.k} / D=${levels.kd9.d}（前日 K=${levels.kd9.prevK} / D=${levels.kd9.prevD}）${levels.kd9.isKdGoldenCrossLow ? ' 📈【日KD低檔黃金交叉止跌確認】' : levels.kd9.k > levels.kd9.d ? '（KD多頭排列）' : '（KD偏弱修正中）'}`;

  const marketGateSummary = isNotStabilized
    ? '🛑【重要風控前提】大盤目前處於空頭架構且「尚未出量止跌」，嚴禁硬選推薦買進標的！請於模組 2 與模組 6 明確宣告「大盤尚未出量止跌，空手觀望」，建議總倉位壓低至 0%～10%（空手為主）。'
    : isBearBrake
    ? '⚠️【風控前提】大盤跌破月線 20MA 且 5MA 下彎（偏空煞車狀態），操作以防守減碼或極輕倉（15%～25%）為主，嚴禁追高。'
    : '🟢【多頭環境】加權守穩月線 20MA 之上，依量價結構決定加碼或逢回承接節奏。';

  const soxChangePct = market.usIndices.sox?.changePercent ?? 0;
  const nasdaqChangePct = market.usIndices.nasdaq?.changePercent ?? 0;
  const isUsShockOvernight = Math.abs(soxChangePct) >= 1.5 || Math.abs(nasdaqChangePct) >= 1.5;
  const usShockDirective = isUsShockOvernight
    ? `🚨【昨夜美股劇烈波動強制溯源指令】：昨夜費半 (${soxChangePct > 0 ? '+' : ''}${soxChangePct}%) 或那指 (${nasdaqChangePct > 0 ? '+' : ''}${nasdaqChangePct}%) 單日漲跌幅絕對值已達 >= 1.5%！第 1 節與第 5 節【必須優先】從上方英文／中文隔夜新聞與 Google Search 查出具體導火線事件（例如出口管制法案、信評降評、地緣政治、油價暴漲、權值股財報或總經數據），嚴禁只寫空泛的「美股重挫／走強」或自行推測成「外資下修目標價」。`
    : `【隔夜美股導火線溯源原則】：若昨夜費半 (^SOX) 或那指 (^IXIC) 單日漲跌幅絕對值 >= 1.5%，第 1 節與第 5 節必須優先從英文／中文隔夜新聞與 Google Search 查出具體導火線事件（例如法案、信評降評、地緣政治、油價暴漲、權值股財報），嚴禁只寫空泛的「美股重挫」或自行推測成「外資下修目標價」。`;

  const prompt = `你是一位擁有 20 年實戰經驗的機構量化操盤手。你的風格是「極度精簡、一句入魂、全為實戰解讀」，**嚴禁冗長數據複述與官腔廢話**，讓投資人在 **1 分鐘內讀完** 就知道今天為什麼漲跌、反彈該逃還是該買、有哪些產業新聞與外資評等催化、以及開盤前 30 分鐘怎麼做！

請根據以下【100% 真實即時市場大數據與新聞】，撰寫今日（${todayTaipeiDate} ${todayWeekday}）09:00 現貨開盤前的【每日操盤早報（6 大實戰完整版）】。
${marketGateSummary}
${usShockDirective}

═════════════════════════════════════════════════════════════════
【全市場真實即時量化數據】
═════════════════════════════════════════════════════════════════
1. 即時指數、08:45 台指期與跨市場風險風向球：
   - 臺灣加權指數 (TAIEX)：${taiexPrice} 點 (${(market.taiex?.change ?? 0) > 0 ? '+' : ''}${market.taiex?.change ?? 0} 點, ${taiexChangePct > 0 ? '+' : ''}${taiexChangePct}%)
   - 櫃買指數 (TPEx)：${market.tpex?.price ?? 0} 點 (${(market.tpex?.changePercent ?? 0) > 0 ? '+' : ''}${market.tpex?.changePercent ?? 0}%)
   - 台指期 (WTX&，08:45開盤)：${wtxPromptLine}
   - 昨夜費半 (^SOX)：${soxChangePct > 0 ? '+' : ''}${soxChangePct}%｜台積電 ADR (TSM)：${(market.usIndices.tsm?.changePercent ?? 0) > 0 ? '+' : ''}${market.usIndices.tsm?.changePercent ?? 0}%｜道瓊：${(market.usIndices.dow?.changePercent ?? 0) > 0 ? '+' : ''}${market.usIndices.dow?.changePercent ?? 0}%｜那指：${nasdaqChangePct > 0 ? '+' : ''}${nasdaqChangePct}%
   - 恐慌指數 (^VIX)：${vixPromptText}｜美國 10 年期公債殖利率 (^TNX)：${tnxPromptText}
   - 加密貨幣跨市場流動性風向：${btcAlertLine}

2. 大盤均線、點位、量價結構與日 KD：
   - 5MA：${levels.ma5} 點（${isAboveMa5 ? '現價站穩 5MA 之上，5MA 為短期支撐' : '現價在 5MA 之下，5MA 為短均反壓'}）｜10MA：${levels.ma10} 點｜20MA 月線：${levels.ma20} 點｜60MA 季線：${levels.ma60} 點｜240MA 年線：${levels.ma240} 點
   - 近 20 日最大量爆量換手 K 棒支撐區：${maxVolBarText}
   - 加權日 KD(9,3,3)：${taiexKdText}
   - 前日高/低/收：${levels.prevHigh} / ${levels.prevLow} / ${levels.prevClose} 點
   - 多空分水嶺 (Pivot)：${pivotPoint} 點｜第一壓力 (R1)：${resistance1} 點｜第二重壓 (R2/60MA)：${resistance2} 點｜下檔支撐 (S1)：${support1} 點
   - 最新量能比（對照近 5 日均量）：${volRatioText}
   - 大盤體質判定：${regime?.suggestionText || (isAboveMa5 ? '偏多震盪' : '偏空防守')}

3. 籌碼、外資期貨未平倉、融資與匯率（最新已結算日 ${settledDate}）：
   - 三大法人現貨合計：${inst.totalNetTwdBillion >= 0 ? '+' : ''}${inst.totalNetTwdBillion} 億（外資 ${inst.foreignNetTwdBillion >= 0 ? '+' : ''}${inst.foreignNetTwdBillion} 億 / 投信 ${inst.trustNetTwdBillion >= 0 ? '+' : ''}${inst.trustNetTwdBillion} 億 / 自營 ${inst.dealerNetTwdBillion >= 0 ? '+' : ''}${inst.dealerNetTwdBillion} 億）
   - 外資台指期未平倉淨口數 (TX)：${foreignFuturesOIText}
   - 全市場融資餘額：${marginData.marginTotalBillion > 0 ? marginData.marginTotalBillion + ' 億' : marginData.marginTotalLots.toLocaleString() + ' 張'}（單日 ${marginData.marginChangeBillion >= 0 ? '+' : ''}${marginData.marginChangeBillion} 億）
   - 上市大盤融資維持率：${marginData.marginMaintenanceRatio !== null ? `${marginData.marginMaintenanceRatio}%（資料日 ${marginData.marginMaintenanceDate || settledDate}；<166% 警戒、135%~140% 斷頭高風險）` : `暫無直連值，請透過 Google Search 查證 ${settledDate} 最新上市融資維持率%`}
   - 美元兌新台幣匯率：${twdFxPromptText}
   - 投信鎖碼買超 Top 3（淨買超金額排行）：
${topTrustStr}
   - 外資買超 Top 3（淨買超金額排行）：
${topForeignStr}
   - 法人主流板塊：${focusThemesStr}
   - 產業族群資金流向與成交金額異常放大雷達（證交所盤後全市場統計）：
${sectorFlowText}

4. 行事曆與近 ${isMonday ? '72 小時（含週末）' : '24 小時'}重點新聞（含英文美股即時頭條、地緣政治與異常吸金族群動態反查，真實來源）：
   - ${txSettlement.isWithinNext7Days ? `台指期月結算（距今 ${txSettlement.daysAway} 天，屬未來一週內事件）：${txSettlement.label}` : `下次台指期月結算為 ${txSettlement.mmdd}（${txSettlement.label}，距今 ${txSettlement.daysAway} 天，已超過 7 天，【禁止列入「未來一週關鍵事件」清單】，僅可作為一般備註或省略）`}
${industryNewsStr}

═════════════════════════════════════════════════════════════════
【強制格式要求】：必須完整輸出全部 6 個編號模組（總字數精煉於 1,400~2,400 字，每個模組精簡有力），**嚴禁遺漏第 5 節新聞與第 6 節未來一週事件，嚴禁變更編號標題**！
═════════════════════════════════════════════════════════════════

# 🎯 今日操盤早報（6 大實戰精華）

### 1. 今日盤勢一句話定調與漲跌原因
- 第一行直接給出「一句話定調」（例：【空頭弱彈逃命格局】或【多頭量增攻擊格局】）。
- 用 2~3 點精簡條列拆解今日真正漲跌驅動源：昨夜費半 / 那指 / TSM ADR 傳導、08:45 台指期正逆價差（${basisText}）、外資期貨淨口數壓力（${foreignFuturesOIText}）、VIX (${vix ? vix.price : 'N/A'}) / 美債殖利率 (${tnx ? tnx.price + '%' : 'N/A'})${isBtcExtreme ? '與 BTC 極端波動引發之跨市場 Risk-Off 傳導' : ''}。
- **強制導火線查證**：若昨夜費半 (^SOX) 或那指 (^IXIC) 漲跌幅絕對值 >= 1.5%，必須優先從英文／中文隔夜新聞與 Google Search 點出**具體事件導火線**（例如出口管制、法案、信評降評、地緣政治、油價暴漲或權值股財報），嚴禁只寫空泛的「美股重挫」或自行臆測為「外資下修目標價」。

### 2. 量價結構與反彈性質判別
- 運用實戰量價鐵律診斷目前結構：
  * **價漲量縮** ＝ 反彈逃命波（逢高減碼、嚴禁追價）
  * **價跌量縮** ＝ 殺盤竭盡惜售（觀察築底，等出量紅K確認）
  * **價跌量增** ＝ 法人倒貨或融資斷頭（嚴禁接刀、空手觀望）
  * **價漲量增** ＝ 真買盤換手攻擊（站穩關鍵位方可偏多操作）
- 結合加權 **日 KD(9,3,3)（${taiexKdText}）** 輔助研判止跌轉折成熟度。
- **明確回答實戰核心問題**：今日若出現反彈，究竟是「逃命減碼波」還是「可進場的真轉折」？給出**具體量化判別門檻**（例如：必須帶量收復 ${Math.max(pivotPoint, levels.ma5)} 點且預估量放大至 5 日均量以上，否則視為無量反彈逃命波）。${isNotStabilized ? '\n- **強制結論**：目前大盤尚未出量止跌，請直接明示「🛑 大盤尚未出量止跌，空手觀望」，切勿硬挑買進標的。' : ''}

### 3. 今日大盤關鍵點位（含 Pivot / R1 / R2 / S1 與中線結構防線）
- 列出核心點位＋一句觸價動作，絕不囉嗦：
  * **多空分水嶺 (Pivot)**：**${pivotPoint} 點**（站穩／跌破對應動作）
  * **上方第一壓力 (R1)**：**${resistance1} 點**（${isAboveMa5 ? '前高短線反壓，未放量突破慎防留上影線拉回' : '前高與 5MA 反壓區'}）
  * **上方第二重壓 (R2 / 60MA)**：**${resistance2} 點**（季線 60MA ${levels.ma60} 與波段重壓，觸及易湧獲利與解套賣壓）
  * **下檔防守支撐 (S1)**：**${support1} 點**（5MA ${levels.ma5} / 20MA ${levels.ma20} 防線，跌破果斷減碼停損）
  * **中線結構防線（年線 240MA & 爆量換手區）**：**年線 240MA ${levels.ma240} 點**；**近 20 日爆量換手 K 棒區 ${maxVolBarText}**（守穩則中線籌碼未潰散，跌破須嚴防波段停損賣壓）。

### 4. 籌碼、外資期貨淨空單、VIX 風險與匯率風向
- 一行看懂三大法人現貨合計（${inst.totalNetTwdBillion >= 0 ? '+' : ''}${inst.totalNetTwdBillion} 億；外資 vs 投信對作或同步）並對照 **外資台指期未平倉淨口數（${foreignFuturesOIText}）**，明確點出外資是否「現貨買超但期貨滿手空單避險」。
- 明確解讀 **VIX 恐慌指數（${vixPromptText}）**、**美國 10 年債殖利率（${tnxPromptText}）**${isBtcExtreme ? ` 與 **${btcAlertLine}**` : ''} 對台股開盤風險胃納的影響。
- 明確列出大盤融資餘額、單日消長與 **上市大盤融資維持率（${marginData.marginMaintenanceRatio !== null ? marginData.marginMaintenanceRatio + '%' : '聯網補查最新%'}）**，判讀與 166% 警戒線／135%~140% 斷頭線距離，並解讀台幣匯率（**${twdFxPromptText}**）對外資動向的影響。
- **產業資金流向與量能異常雷達**：直接引用上方「產業族群資金流向雷達」之 **異常吸金 Top 3 族群**（成交額、占比變化與代表股）與 **明顯撤出族群**，一句話點破資金輪動主軸。
- 點名投信買超前 3 檔焦點股（${topPicks.topTrustBuys.slice(0, 3).map(s => `${s.name}(${s.code}) ${formatPickMetric(s)}`).join('、') || '官方籌碼明細暫未取得，請勿編造'}）${isNotStabilized ? '——務必加註「大盤未止跌，僅列觀察清單、嚴禁追價」' : '，點出內資鎖碼保護傘'}。

### 5. 今日產業與重點個股重大新聞（3～5 條深度重點）
- 嚴格依據上述近 24 小時中文／英文 RSS 新聞與 Google Search 即時聯網查證結果，精選最影響今日盤面強弱的 **3～5 條深度重點新聞**（嚴禁憑空捏造假消息）：
  * **必含 1～2 條隔夜國際美股突發／出口管制／降評／油價／中東地緣政治／PCE／CPI／AI 財報等具體導火線（若昨夜費半或那指漲跌幅絕對值 >= 1.5%，首條必須交代真實導火線，嚴禁自行推測成外資下修目標價）**。
  * **必含 2～3 條台股強勢輪動族群（如 PCB、低軌衛星、機器人、CPO、散熱、記憶體、網通、資安、AI）與外資評等／目標價變動**。
- **強制精簡格式（英文新聞請翻成精準繁體中文，嚴禁保留媒體名稱如 \`- Yahoo股市\`、\`- Reuters\` 與官腔廢話）**：每條嚴格遵循下列單行格式，開頭只能用 **\`【利多】\`** 或 **\`【利空】\`**：
  \`- 【利多/利空】事件一句話核心 → 影響族群：XXX｜代表龍頭：名稱(代號)、名稱(代號)\`

### 6. 今日盤中作戰 SOP & 未來一週關鍵事件
- **建議總倉位**：明確寫出單一明確區間（${isNotStabilized ? '大盤未出量止跌，請建議 0% 空手觀望或 <=10% 極輕倉防守' : '例如 40%~55%'}）。
- **開盤前 30 分鐘作戰紀律**：明確分兩條寫清楚「什麼條件逢彈減碼／空手」與「什麼條件才可低接／進場」。
- **未來一週關鍵事件（必列 2~3 個未來 7 天內真實日期事件，強制以台灣時間 UTC+8 核對）**：
  * 格式：\`📅【MM/DD (週X) 台灣時間 HH:MM】事件：一句影響\`（若為全天事件可省略時間）。
  * **台灣時間（UTC+8）強制核對鐵律**：必須嚴格核對今晚至未來 7 天內的真實公布日期與時間——例如美東時間週三 08:30 公布之美國 CPI / PCE / 零售銷售，對應**台灣時間同日週三 21:30**（夏令 20:30），**嚴禁將當晚事件錯算成隔天週四**；美東週三 14:00 FOMC 利率決議則為台灣時間週四 02:00/03:00。
  * ${txSettlement.isWithinNext7Days ? `必含台指期月結算（${txSettlement.label}，距今 ${txSettlement.daysAway} 天）與未來 7 天內真實重要總經／重量級法說財報` : `僅列未來 7 天內之真實重要總經／重量級法說財報；因下次台指期月結算為 ${txSettlement.mmdd}（距今 ${txSettlement.daysAway} 天，超過 7 天），**嚴禁將該結算日放進「未來一週關鍵事件」清單**（僅可於清單下方以一般備註「下次台指期月結算為 ${txSettlement.mmdd}」帶過或直接省略）`}，嚴禁編造過去日期、超過 7 天後的遠期日期或臆測已過時資訊。
`;

  // v4.5.0 靜態備援新聞清洗與族群／龍頭對照輔助（移除媒體來源與冗詞，改為【利多/利空】格式）
  const stripNewsMediaSource = (raw: string): string =>
    raw
      .replace(/\s+[-–—|｜]\s*[^-–—|｜]{2,28}$/u, '')
      .replace(/\s+[-–—]\s*(Yahoo|奇摩|三立|中時|聯合|經濟日報|工商時報|鉅亨網|財訊|今周刊|ETtoday|TVBS|自由時報|中央社|鏡週刊|商周).*$/i, '')
      .trim();

  const inferNewsSectorAndLeaders = (headline: string): { sector: string; leaders: string } => {
    if (/網通|後量子|PQC|Wi-?Fi|5G\s*FWA|中磊|啟碁|智易|合勤控|普萊德/i.test(headline)) {
      return { sector: '網通／後量子通訊', leaders: '啟碁(6285)、中磊(5388)' };
    }
    if (/資安|軟體|駭客|雲端防護|資訊服務/i.test(headline)) {
      return { sector: '資訊服務／資安軟體', leaders: '安碁資訊(6690)、零壹(3029)' };
    }
    if (/量子|加密|比特幣|BTC|虛擬幣/i.test(headline)) {
      return { sector: '資安與高速運算概念', leaders: '台積電(2330)、創意(3443)' };
    }
    if (/低軌衛星|衛星|SpaceX|太空/i.test(headline)) {
      return { sector: '低軌衛星／網通', leaders: '華通(2313)、昇達科(3491)' };
    }
    if (/PCB|銅箔|載板|ABF|玻纖/i.test(headline)) {
      return { sector: 'PCB／載板零組件', leaders: '金像電(2368)、欣興(3037)' };
    }
    if (/CPO|矽光子|光通訊|光收發/i.test(headline)) {
      return { sector: 'CPO／矽光子網通', leaders: '聯鈞(3450)、波若威(3163)' };
    }
    if (/機器人|自動化|工具機|人形/i.test(headline)) {
      return { sector: '機器人／自動化設備', leaders: '上銀(2049)、所羅門(2359)' };
    }
    if (/散熱|液冷|水冷|GB200|GB300/i.test(headline)) {
      return { sector: 'AI 伺服器散熱', leaders: '奇鋐(3017)、雙鴻(3324)' };
    }
    if (/記憶體|DRAM|HBM|NAND|南亞科|華邦電|群聯/i.test(headline)) {
      return { sector: '記憶體／HBM', leaders: '南亞科(2408)、群聯(8299)' };
    }
    if (/CoWoS|先進封裝|封測|設備|晶圓|台積電|半導體|晶片|輝達|NVIDIA|AMD/i.test(headline)) {
      return { sector: '半導體／先進封裝', leaders: '台積電(2330)、日月光投控(3711)' };
    }
    if (/AI伺服器|伺服器|鴻海|廣達|緯創|緯穎/i.test(headline)) {
      return { sector: 'AI 伺服器代工', leaders: '鴻海(2317)、廣達(2382)' };
    }
    if (/航運|貨櫃|運價|長榮|陽明|萬海/i.test(headline)) {
      return { sector: '航運貨櫃', leaders: '長榮(2603)、陽明(2609)' };
    }
    if (/重電|電網|綠能|儲能|華城|中興電/i.test(headline)) {
      return { sector: '重電／電力設備', leaders: '華城(1519)、中興電(1513)' };
    }
    if (/聯準會|Fed|FOMC|通膨|CPI|降息|升息|美債|殖利率|關稅|匯率/i.test(headline)) {
      return { sector: '大盤權值與金融壽險', leaders: '台積電(2330)、富邦金(2881)' };
    }
    return { sector: '台股主流電子與權值', leaders: '台積電(2330)、聯發科(2454)' };
  };

  // 預先組裝真實數據第 5、6 節備援（確保即使模型偶發截斷也 100% 鎖定完整 6 大模組）
  const fallbackIndustryTop =
    industryNews.length > 0
      ? industryNews
          .slice(0, 5)
          .map((n) => {
            const cleanHeadline = stripNewsMediaSource(n);
            const isNeg = /下修|調降|衰退|利空|砍單|跌破|重挫|虧損|警示|延遲|延後|示警|冷凍|跌停|不如預期|調查|聽證|破底/.test(
              cleanHeadline
            );
            const tag = isNeg ? '【利空】' : '【利多】';
            const { sector, leaders } = inferNewsSectorAndLeaders(cleanHeadline);
            return `- ${tag}${cleanHeadline} → 影響族群：${sector}｜代表龍頭：${leaders}`;
          })
          .join('\n')
      : '- （過去 24 小時重大產業與重點個股新聞暫未取得，開盤以權值與法人籌碼流向為準）。';

  const suggestedPosFallback = isNotStabilized
    ? '**0%（空手觀望）**，絕不逆勢接刀'
    : isBearBrake
    ? '**15% ~ 25%**（嚴格輕倉防守，不追價）'
    : '**45% ~ 60%**（保留四成以上現金應對波動）';

  const fallbackSection5 = `### 5. 今日產業與重點個股重大新聞（3～5 條深度重點）\n${fallbackIndustryTop}`;
  const fallbackSection6 =
    `### 6. 今日盤中作戰 SOP & 未來一週關鍵事件\n` +
    `- **建議總倉位**：${suggestedPosFallback}。\n` +
    `- **開盤 30 分鐘執行紀律**：\n` +
    `  * **逢彈減碼／空手條件**：${isNotStabilized ? '大盤尚未出量站回 5MA 前一律空手觀望，既有持股反彈無量即分批減碼降風險。' : `開高逼近壓力 R1 (${resistance1} 點) 或 R2 (${resistance2} 點) 且預估量低於 5 日均量時不追價，獲利股分批入袋。`}\n` +
    `  * **進場／試單條件**：${isNotStabilized ? '須等加權帶量翻紅止跌並守穩分水嶺，才重新評估低基期或強勢抗跌股。' : `回測 Pivot (${pivotPoint} 點) 或 5MA (${levels.ma5} 點) 呈量縮止跌時，分批承接投信連買且站穩均線標的；持股破 20MA 或停損線果斷出場。`}\n` +
    `- **未來一週關鍵事件**：\n` +
    (txSettlement.isWithinNext7Days
      ? `  * 📅【台指期月結算】${txSettlement.label}：留意結算日前後外資期貨未平倉換倉波動。\n`
      : '') +
    `  * 📅【美國總經與利率焦點】關注本週即將公布之美國通膨與就業數據（美東盤前／台灣時間晚間公布），牽動美元與費半走勢。\n` +
    `  * 📅【權值與產業法說】追蹤 AI 伺服器、先進封裝與記憶體族群最新營收與法說展望。` +
    (txSettlement.isWithinNext7Days
      ? ''
      : `\n- **備註**：下次台指期月結算為 ${txSettlement.mmdd}（${txSettlement.label}，距今 ${txSettlement.daysAway} 天，非未來一週事件）。`);

  // Candidate models: Active Gemini models in priority order
  const candidateModels = [
    'gemini-3.8-flash',
    'gemini-3.5-flash-lite',
    'gemini-flash-latest',
  ];

  let generatedMarkdown = '';
  let usedModel = 'gemini-3.8-flash';
  const geminiErrors: string[] = [];

  let ai: any = null;
  try {
    ai = await getAiClient();
  } catch (clientErr: any) {
    const msg = clientErr?.message || String(clientErr);
    console.error('[MorningBriefing] Gemini client 初始化失敗:', msg);
    geminiErrors.push(`clientInit: ${msg}`);
  }

  if (ai) {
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
        geminiErrors.push(`${modelName}(search): empty response`);
      } catch (searchErr: any) {
        const searchMsg = searchErr?.message || String(searchErr);
        console.warn(`Model ${modelName} with Google Search failed, falling back to standard prompt:`, searchMsg);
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
          geminiErrors.push(`${modelName}(plain): empty response (search err: ${searchMsg})`);
        } catch (err: any) {
          const plainMsg = err?.message || String(err);
          console.warn(`Model ${modelName} failed in morning briefing:`, plainMsg);
          geminiErrors.push(`${modelName}: ${plainMsg}`);
        }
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
    usedModel = 'STATIC_FALLBACK';
    const joinedErrors = geminiErrors.join(' ; ') || '未知錯誤（未回傳內容）';
    console.error(
      `[MorningBriefing] 所有 Gemini 模型呼叫失敗，退回 STATIC_FALLBACK 備援模板。錯誤明細: ${joinedErrors}`
    );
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
      topPicks.topTrustBuys.slice(0, 3).map((s) => `${s.name}(${s.code}) ${formatPickMetric(s)}`).join('、') ||
      '（官方籌碼明細暫未取得）';

    generatedMarkdown = `⚠️【AI 生成失敗，目前為靜態備援｜原因：${joinedErrors}】

# 🎯 今日操盤早報（6 大實戰精華）

### 1. 今日盤勢一句話定調與漲跌原因
- **今日定調**：${headlineTone}
- **美股與跨市場風險傳導**：昨夜費半 ${((market.usIndices.sox?.changePercent ?? 0) >= 0 ? '+' : '') + (market.usIndices.sox?.changePercent ?? 0)}%、台積電 ADR ${((market.usIndices.tsm?.changePercent ?? 0) >= 0 ? '+' : '') + (market.usIndices.tsm?.changePercent ?? 0)}%；VIX 恐慌指數 **${vixPromptText}**、美國 10 年債殖利率 **${tnxPromptText}**；${wtxFallbackClause}。${isBtcExtreme ? `\n- **加密貨幣警示**：${btcAlertLine}` : ''}
- **籌碼驅動**：三大法人昨日現貨合計 ${inst.totalNetTwdBillion >= 0 ? '+' : ''}${inst.totalNetTwdBillion} 億（外資 ${inst.foreignNetTwdBillion >= 0 ? '+' : ''}${inst.foreignNetTwdBillion} 億、投信 ${inst.trustNetTwdBillion >= 0 ? '+' : ''}${inst.trustNetTwdBillion} 億），外資台指期未平倉 **${foreignFuturesOIText}**。

### 2. 量價結構與反彈性質判別
- ${volumeVerdict}
- **加權日 KD(9,3,3)**：${taiexKdText}。
- **判別門檻**：多頭確認須見**帶量站穩 ${Math.max(pivotPoint, levels.ma5)} 點**；反之若開高走低跌破 **${pivotPoint} 點** 或量能不足，逢彈皆以減碼防守為優先。

### 3. 今日大盤關鍵點位（含 Pivot / R1 / R2 / S1 與中線結構防線）
- **多空分水嶺 (Pivot)**：**${pivotPoint} 點**（站穩偏多操作，跌破立即轉防守）。
- **上方第一壓力 (R1)**：**${resistance1} 點**（${isAboveMa5 ? '前高短線反壓，未放量前易遇解套賣壓' : '5MA 與前高反壓區，無量反彈至此宜減碼'}）。
- **上方第二重壓 (R2 / 60MA)**：**${resistance2} 點**（季線 60MA ${levels.ma60} 與波段重壓，遇壓拉回慎防長上影線）。
- **下檔防守支撐 (S1)**：**${support1} 點**（5MA ${levels.ma5} / 20MA ${levels.ma20} 防線，失守果斷降倉停損）。
- **中線結構防線**：**年線 240MA ${levels.ma240} 點**；**近 20 日爆量換手 K 棒支撐區 ${maxVolBarText}**（中線多空防線，守穩則大資金換手有效）。

### 4. 籌碼、外資期貨淨空單、VIX 風險與匯率風向
- **三大法人現貨**：合計 ${inst.totalNetTwdBillion >= 0 ? '+' : ''}${inst.totalNetTwdBillion} 億（外資 ${inst.foreignNetTwdBillion >= 0 ? '+' : ''}${inst.foreignNetTwdBillion} 億 / 投信 ${inst.trustNetTwdBillion >= 0 ? '+' : ''}${inst.trustNetTwdBillion} 億 / 自營 ${inst.dealerNetTwdBillion >= 0 ? '+' : ''}${inst.dealerNetTwdBillion} 億）。
- **外資台指期未平倉**：${foreignFuturesOIText}。
- **跨市場風險**：VIX **${vixPromptText}**｜美國 10 年債殖利率 **${tnxPromptText}**｜${btcAlertLine}。
- **融資與維持率**：全市場融資餘額 ${marginData.marginTotalBillion > 0 ? marginData.marginTotalBillion + ' 億' : marginData.marginTotalLots.toLocaleString() + ' 張'}（單日 ${marginData.marginChangeBillion >= 0 ? '+' : ''}${marginData.marginChangeBillion} 億）${marginData.marginMaintenanceRatio !== null ? `；上市維持率 **${marginData.marginMaintenanceRatio}%**（${marginData.marginMaintenanceRatio < 140 ? '逼近 135%~140% 斷頭高風險區' : marginData.marginMaintenanceRatio < 166 ? '低於 166% 警戒線，留意追繳賣壓' : '維持於 166% 安全線之上'}）` : '（持續追蹤 166% 警戒線與 135%~140% 斷頭區）'}。
- **台幣匯率**：美元兌新台幣 **${twdFxPromptText}**，影響外資權值股提款節奏。
- **產業族群資金流向與成交額異常雷達**：
${sectorFlowText}
- **投信鎖碼 Top 3（淨買超金額排行）**：${trustTop3Names}${isNotStabilized ? '（⚠️ 大盤尚未出量止跌，僅列觀察名單、嚴禁追價）' : '（內資保護傘焦點）'}。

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

  setDailyMorningBriefingCache(todayTaipeiDate, result);

  // 存入 Supabase 雲端資料庫 market_briefings 表（容錯處理，不阻斷早報回傳與推播）
  await saveMarketBriefingToSupabase({
    date: result.date || todayTaipeiDate,
    markdown: result.markdown || '',
    model: result.model || usedModel,
  }).catch((err: any) => {
    console.warn('[MorningBriefing] saveMarketBriefingToSupabase failed:', err?.message || err);
  });

  return result;
}

// =========================================================================
// 自選股防洗盤機制 ── 晚間 21:30 籌碼深層診斷與專屬量化晨會戰報
// =========================================================================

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
export function countTradingDaysSince(entryDateStr: string, todayDateStr: string): number {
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
 * 搜尋近 7 日 Google News RSS 負面關鍵字（精準複合詞組，排除毛利率恢復成長／調升目標價等利多新聞）
 */
export async function fetchStockNegativeNews7d(symbol: string, name: string): Promise<string[]> {
  const { fetchWithTimeout } = getDeps();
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
      const negKeywordRegex =
        /降評|下修|調降|砍單|虧損|衰退|利空|毛利率(?:下滑|衰退|承壓|腰斬|轉負|惡化)|原料(?:飆漲|大漲|缺料|上漲衝擊)|下修目標價|調降目標價|目標價下修|目標價調降/;
      const positiveExcludeRegex =
        /毛利率恢復成長|毛利率創高|調升目標價|上調目標價|上修目標價|看好目標價/;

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
          // 排除明顯利多詞（如毛利率恢復成長、毛利率創高、調升/上修目標價）
          if (positiveExcludeRegex.test(rawTitle)) {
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
export async function fetchSingleStockChips(symbol: string): Promise<{
  settledDate: string;
  trustNetLots: number;
  foreignNetLots: number;
  trustNet5d: number;
  foreignNet5d: number;
  marginChangeLots: number;
}> {
  const { fetchWithTimeout, safeParseJsonResponse } = getDeps();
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
export async function getWatchlistStockDiagnostics(
  symbols: string[],
  portfolioItems?: any[]
): Promise<Record<string, WatchlistStockDiagnostic>> {
  const {
    getTaipeiMarketStatus,
    fetchBatchTWSEMisQuotes,
    fetchAllMarketLatestRevenue,
    getStockName,
    getStockHistoricalKlines,
    calculateMovingAverage,
    estimateIntradayVolume,
    getTurnaroundCachedRevenueYoY,
  } = getDeps();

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
        const cachedTurnaroundRevYoY = getTurnaroundCachedRevenueYoY(sym);
        const revenueYoY: number | null =
          officialRev && typeof officialRev.revenueYoY === 'number' && !isNaN(officialRev.revenueYoY)
            ? Number(officialRev.revenueYoY.toFixed(2))
            : typeof cachedTurnaroundRevYoY === 'number' && !isNaN(cachedTurnaroundRevYoY)
            ? Number(cachedTurnaroundRevYoY.toFixed(2))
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
 * 升級三：自選持股每日 20:30 量化健檢戰報 (三色續抱燈號)
 */
export async function generateWatchlistBriefing(
  symbols: string[],
  diagnostics: Record<string, WatchlistStockDiagnostic>,
  force = false
): Promise<{ markdown: string; model: string; date: string }> {
  const { getTaipeiDateString } = getDeps();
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

  const prompt = `你是一位頂尖的資深台股量化操盤手與風險控制官。請針對使用者目前持有的【${symbols.length} 檔自選持股】，結合今日最新收盤價、持有交易天數、未實現損益%、5MA/10MA/20MA 狀態、近 5 日外資與投信累計買賣超、融資消長、最新營收 YoY% 與近 7 日財經新聞負面關鍵字掃描結果，撰寫今日 20:30 結算之【每日持股續抱診斷戰報】。嚴禁憑空捏造任何數據或篡改既定處置燈號！

【自選持股 20:30 全方位量化體檢數據】：
${stockLines}

請嚴格依照以下 4 大板塊輸出繁體中文 Markdown 戰報，並在報告中清楚標註每檔股票的處置燈號（🟢 續抱發酵 / 🟡 減碼觀察 / 🔴 建議出場）：

# 📊 自選持股每日 20:30 量化診斷戰報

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
    'gemini-3.8-flash',
    'gemini-3.5-flash-lite',
    'gemini-flash-latest',
  ];
  let generatedMarkdown = '';
  let usedModel = 'gemini-3.8-flash';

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

    generatedMarkdown = `# 📊 自選持股每日 20:30 量化診斷戰報\n\n---\n\n### A. 持股續抱診斷總覽（三色燈號總結）\n目前追蹤共 **${symbols.length}** 檔持股：🟢 續抱發酵 **${greenCount}** 檔｜🟡 減碼觀察 **${yellowCount}** 檔｜🔴 建議出場 **${redCount}** 檔。\n\n### B. 個股處置燈號與持有週期評估\n${detailBullets}\n\n### C. 明日開盤執行紀律 SOP\n- 🔴 建議出場：開盤嚴守紀律停損或了結，嚴禁凹單。\n- 🟡 減碼觀察：反彈未站回關鍵均線前先行縮減部位或縮短持有週期。\n- 🟢 續抱發酵：依 5MA / 10MA / 20MA 移動防守線續抱讓獲利奔跑。`;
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

/**
 * v4.7.0：彙整「20:30 台股盤後覆盤與明日預備晚報」三大模組所需即時資料
 * 1. 今日台股盤後籌碼總結（加權收盤/量能比、三大法人現貨、外資台指期未平倉、融資餘額與維持率）
 * 2. 明日預備關注名單 Top 3（優先取使用者積極觀察清單，不足 3 檔時由今日高分強勢動能或低基期 RIGHT_BUY 補齊）
 * 3. 庫存持股三色燈號診斷（支援空手 0 檔正常產出晚報，不中斷推播）
 */
export async function collectEveningReviewContext(params: {
  portfolio: any[];
  watchRadarList: WatchRadarItem[];
  fetchMomentumStocks?: () => Promise<any[]>;
  fetchTurnaroundStocks?: () => Promise<any[]>;
}): Promise<EveningBriefingContext> {
  const { getTaipeiDateString, getLatestSettledTradingDate, getStockName, fetchDispositionStockMap } = getDeps();
  const todayTaipeiDate = getTaipeiDateString();
  const settledDate = getLatestSettledTradingDate();

  const rawSymbols = Array.isArray(params.portfolio) ? params.portfolio.map((p) => p?.symbol) : [];
  const portfolioSymbols = Array.from(new Set(rawSymbols))
    .map((s) => String(s || '').trim())
    .filter((s) => /^[1-9][0-9]{3}$/.test(s));

  const radarList = Array.isArray(params.watchRadarList) ? params.watchRadarList : [];
  const needScreenerSupplement = radarList.length < 3;

  const withSafeTimeout = <T>(p: Promise<T>, ms: number, fallback: T, label: string): Promise<T> =>
    Promise.race([
      p.catch((err: any) => {
        console.warn(`[EveningReview] ${label} failed:`, err?.message || err);
        return fallback;
      }),
      new Promise<T>((resolve) =>
        setTimeout(() => {
          console.warn(`[EveningReview] ${label} timed out after ${ms}ms`);
          resolve(fallback);
        }, ms)
      ),
    ]);

  const [market, inst, marginData, foreignFuturesOI, levels, diagnostics, momentumList, turnaroundList, dispositionMap] =
    await Promise.all([
      withSafeTimeout(
        getMarketOverview(),
        12000,
        {
          taiex: { price: 0, change: 0, changePercent: 0 },
          marketRegime: undefined,
        } as any,
        'getMarketOverview'
      ),
      withSafeTimeout(
        fetchTWSEInstitutionalSummary(),
        10000,
        {
          date: todayTaipeiDate,
          foreignNetTwdBillion: 0,
          trustNetTwdBillion: 0,
          dealerNetTwdBillion: 0,
          totalNetTwdBillion: 0,
        },
        'fetchTWSEInstitutionalSummary'
      ),
      withSafeTimeout(
        fetchMarketMarginOverview(settledDate),
        10000,
        {
          marginTotalLots: 0,
          marginChangeLots: 0,
          marginTotalBillion: 0,
          marginChangeBillion: 0,
          marginMaintenanceRatio: null,
        },
        'fetchMarketMarginOverview'
      ),
      withSafeTimeout(fetchTaifexForeignNetOI(), 10000, null, 'fetchTaifexForeignNetOI'),
      withSafeTimeout(fetchTaiexKeyLevels(), 14000, null as any, 'fetchTaiexKeyLevels'),
      portfolioSymbols.length > 0
        ? withSafeTimeout(
            getWatchlistStockDiagnostics(portfolioSymbols, params.portfolio),
            15000,
            {} as Record<string, WatchlistStockDiagnostic>,
            'getWatchlistStockDiagnostics'
          )
        : Promise.resolve({} as Record<string, WatchlistStockDiagnostic>),
      needScreenerSupplement && params.fetchMomentumStocks
        ? withSafeTimeout(params.fetchMomentumStocks(), 15000, [] as any[], 'fetchMomentumStocks')
        : Promise.resolve([] as any[]),
      needScreenerSupplement && params.fetchTurnaroundStocks
        ? withSafeTimeout(params.fetchTurnaroundStocks(), 15000, [] as any[], 'fetchTurnaroundStocks')
        : Promise.resolve([] as any[]),
      withSafeTimeout(
        fetchDispositionStockMap(),
        8000,
        new Map<string, { symbol: string; period: string; reason: string }>(),
        'fetchDispositionStockMap'
      ),
    ]);

  const taiexPrice =
    typeof market?.taiex?.price === 'number' && market.taiex.price > 0
      ? Number(market.taiex.price.toFixed(1))
      : levels?.latestClose || 0;
  const taiexChange =
    typeof market?.taiex?.change === 'number' ? Number(market.taiex.change.toFixed(1)) : 0;
  const taiexChangePercent =
    typeof market?.taiex?.changePercent === 'number'
      ? Number(market.taiex.changePercent.toFixed(2))
      : levels?.latestChangePct ?? 0;

  const marketSummary: EveningMarketChipsSummary = {
    taiexPrice,
    taiexChange,
    taiexChangePercent,
    volumeRatio5d: levels?.volumeRatio5d ?? null,
    totalNetTwdBillion: inst.totalNetTwdBillion ?? 0,
    foreignNetTwdBillion: inst.foreignNetTwdBillion ?? 0,
    trustNetTwdBillion: inst.trustNetTwdBillion ?? 0,
    dealerNetTwdBillion: inst.dealerNetTwdBillion ?? 0,
    foreignFuturesNetOI: foreignFuturesOI ? foreignFuturesOI.netOI : null,
    foreignFuturesDailyChange: foreignFuturesOI ? foreignFuturesOI.dailyChange : null,
    foreignFuturesDate: foreignFuturesOI?.date,
    marginTotalBillion: marginData.marginTotalBillion ?? 0,
    marginTotalLots: marginData.marginTotalLots ?? 0,
    marginChangeBillion: marginData.marginChangeBillion ?? 0,
    marginMaintenanceRatio: marginData.marginMaintenanceRatio ?? null,
    isMarketNotStabilized: Boolean(market?.marketRegime?.isMarketNotStabilized),
    isBearMarketBrake: Boolean(market?.marketRegime?.isBearMarketBrake),
  };

  // 2. 組裝明日預備關注名單 Top 3：優先使用「積極觀察清單」，不足 3 檔時由高分強勢動能或低基期 RIGHT_BUY 補齊
  const tomorrowWatchTop3: EveningTomorrowWatchItem[] = [];
  const seenSymbols = new Set<string>();

  for (const item of radarList) {
    if (tomorrowWatchTop3.length >= 3) break;
    const sym = String(item?.symbol || '').trim();
    if (!/^[1-9][0-9]{3}$/.test(sym) || seenSymbols.has(sym)) continue;
    seenSymbols.add(sym);
    const disp = dispositionMap.get(sym);
    const targetEntry = item.targetEntryPrice > 0 ? Number(item.targetEntryPrice.toFixed(1)) : undefined;
    let safeStop = item.stopLossPrice > 0 ? Number(item.stopLossPrice.toFixed(1)) : undefined;
    if (targetEntry && (!safeStop || safeStop >= targetEntry)) {
      safeStop = Number((targetEntry * 0.95).toFixed(1));
    }
    tomorrowWatchTop3.push({
      symbol: sym,
      name: item.name || getStockName(sym, sym),
      source: 'WATCH_RADAR',
      tag: disp ? `🚨 處置股警戒(${disp.period})` : '👁️ 積極觀察',
      targetEntryPrice: targetEntry,
      stopLossPrice: safeStop,
      note: item.note,
      dispositionPeriod: disp?.period,
    });
  }

  if (tomorrowWatchTop3.length < 3) {
    const supplementaryCandidates: EveningTomorrowWatchItem[] = [];

    if (Array.isArray(momentumList)) {
      for (const s of momentumList) {
        const sym = String(s?.symbol || '').trim();
        if (!/^[1-9][0-9]{3}$/.test(sym) || seenSymbols.has(sym) || dispositionMap.has(sym)) continue;
        if (!s?.isMatched) continue;
        const score = typeof s?.buyRatingScore === 'number' ? s.buyRatingScore : 0;
        supplementaryCandidates.push({
          symbol: sym,
          name: s.name || getStockName(sym, sym),
          source: 'MOMENTUM',
          tag: '🚀 強勢動能',
          price: typeof s.price === 'number' ? Number(s.price.toFixed(1)) : undefined,
          targetEntryPrice:
            typeof s.suggestedEntryPrice === 'number' && s.suggestedEntryPrice > 0
              ? Number(s.suggestedEntryPrice.toFixed(1))
              : undefined,
          stopLossPrice:
            typeof s.stopLossPrice === 'number' && s.stopLossPrice > 0
              ? Number(s.stopLossPrice.toFixed(1))
              : undefined,
          score,
        });
      }
    }

    if (Array.isArray(turnaroundList)) {
      for (const s of turnaroundList) {
        const sym = String(s?.symbol || '').trim();
        if (!/^[1-9][0-9]{3}$/.test(sym) || seenSymbols.has(sym) || dispositionMap.has(sym)) continue;
        if (s?.turnaroundTier !== 'RIGHT_BUY') continue;
        const score = typeof s?.buyRatingScore === 'number' ? s.buyRatingScore : 0;
        supplementaryCandidates.push({
          symbol: sym,
          name: s.name || getStockName(sym, sym),
          source: 'TURNAROUND',
          tag: '💎 低基期右側',
          price: typeof s.price === 'number' ? Number(s.price.toFixed(1)) : undefined,
          targetEntryPrice:
            typeof s.suggestedEntryPrice === 'number' && s.suggestedEntryPrice > 0
              ? Number(s.suggestedEntryPrice.toFixed(1))
              : undefined,
          stopLossPrice:
            typeof s.stopLossPrice === 'number' && s.stopLossPrice > 0
              ? Number(s.stopLossPrice.toFixed(1))
              : undefined,
          score,
        });
      }
    }

    supplementaryCandidates.sort((a, b) => (b.score ?? 0) - (a.score ?? 0));

    for (const cand of supplementaryCandidates) {
      if (tomorrowWatchTop3.length >= 3) break;
      if (seenSymbols.has(cand.symbol)) continue;
      seenSymbols.add(cand.symbol);
      tomorrowWatchTop3.push(cand);
    }
  }

  const officialDispositions: Record<string, { period: string; reason: string }> = {};
  for (const sym of [...portfolioSymbols, ...tomorrowWatchTop3.map((w) => w.symbol)]) {
    const disp = dispositionMap.get(sym);
    if (disp) {
      officialDispositions[sym] = { period: disp.period, reason: disp.reason };
    }
  }

  return {
    dateStr: todayTaipeiDate,
    marketSummary,
    tomorrowWatchTop3,
    portfolioSymbols,
    diagnostics,
    officialDispositions,
  };
}
