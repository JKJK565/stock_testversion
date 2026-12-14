import 'dotenv/config';
import fs from 'fs';
import path from 'path';

const FINMIND_TOKEN = process.env.FINMIND_TOKEN || '';

// -------------------------------------------------------------------------
// 依賴注入介面 (避免與 server.ts 產生循環引用)
// -------------------------------------------------------------------------
export interface MarketDataDeps {
  getTaipeiDateString: (d?: Date) => string;
  getTaipeiMarketStatus: () => {
    dateString: string;
    timeString: string;
    isWeekday: boolean;
    timeInMinutes: number;
    isIntradayTrading: boolean;
    elapsed: number;
    [key: string]: any;
  };
  fetchWithTimeout: (
    url: string,
    options?: RequestInit,
    timeoutMs?: number
  ) => Promise<globalThis.Response>;
  safeParseJsonResponse: <T = any>(
    res: globalThis.Response,
    endpointLabel?: string
  ) => Promise<T | null>;
  fetchDayMargin: (
    dateStr: string
  ) => Promise<Map<string, { todayBalance: number; changeLots: number; [key: string]: any }>>;
  calculateKD9: (
    histHighs: number[] | undefined,
    histLows: number[] | undefined,
    histCloses: number[],
    curPrice?: number
  ) => { k: number; d: number; prevK: number; prevD: number; isKdGoldenCrossLow: boolean };
  getStockInfoMap?: () => Map<string, { name: string; industry: string; type?: string }>;
}

let marketDeps: MarketDataDeps | null = null;

export function registerMarketDataDeps(deps: MarketDataDeps) {
  marketDeps = deps;
}

function getDeps(): MarketDataDeps {
  if (!marketDeps) {
    throw new Error('[marketData] Dependencies not registered. Call registerMarketDataDeps() on server startup.');
  }
  return marketDeps;
}

// -------------------------------------------------------------------------
// 市場行情型別定義
// -------------------------------------------------------------------------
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
  isHighRisk?: boolean;
  isExtremeMove?: boolean;
}

export interface TaifexForeignNetOI {
  date: string;
  netOI: number;
  dailyChange: number;
  longOI?: number;
  shortOI?: number;
}

export interface TaiexMaxVolBar20d {
  date: string;
  close: number;
  low: number;
  high: number;
  volume: number;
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

export interface InstitutionalSummary {
  trustNetTwdBillion: number;
  foreignNetTwdBillion: number;
  dealerNetTwdBillion: number;
  totalNetTwdBillion: number;
  date: string;
}

// In-Memory Market Cache
export let marketCache: { data: MarketOverviewResponse; expireAt: number } | null = null;
export const MARKET_CACHE_TTL_MS = 15 * 1000; // 15 seconds

// 1. Fetch Realtime TAIEX & TPEx from Taiwan Stock Exchange Official MIS API
// https://mis.twse.com.tw/stock/api/getStockInfo.jsp?ex_ch=tse_t00.tw|otc_o00.tw
// Helper to fetch TAIEX and TPEx from Yahoo Finance as rock-solid fallback for overseas IPs
export async function fetchYahooTaiwanIndex(
  symbolEncoded: string,
  symbolLabel: string,
  displayName: string
): Promise<MarketIndexItem | null> {
  const { getTaipeiDateString, fetchWithTimeout, safeParseJsonResponse } = getDeps();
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

export async function fetchFugleTaiwanIndex(
  fugleSymbol: 'IX0001' | 'IX0043',
  symbolLabel: string,
  displayName: string,
  fugleKey: string
): Promise<MarketIndexItem | null> {
  const { getTaipeiDateString, getTaipeiMarketStatus, fetchWithTimeout, safeParseJsonResponse } = getDeps();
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

export interface FugleSectorQuote {
  symbol: string;
  name: string;
  price: number;
  prevClose: number;
  change: number;
  changePercent: number;
  matchKeywords: string[];
}

export const FUGLE_CORE_SECTORS: Array<{
  symbol: string;
  name: string;
  matchKeywords: string[];
}> = [
  { symbol: 'IX0028', name: '半導體', matchKeywords: ['半導體', 'CoWoS', '先進封裝', 'IC設計', '晶圓', '封測', '探針卡', 'MCU'] },
  { symbol: 'IX0034', name: '資訊服務（資安軟體）', matchKeywords: ['資訊服務', '資安', '軟體', '雲端', '系統整合'] },
  { symbol: 'IX0032', name: '電子零組件（PCB/被動）', matchKeywords: ['電子零組件', 'PCB', 'CCL', '銅箔基板', '載板', 'ABF', '被動元件', '散熱', '連接器', '電源'] },
  { symbol: 'IX0029', name: '電腦及週邊', matchKeywords: ['電腦及週邊', 'AI硬體', '伺服器', '機殼', '滑軌', '導軌', '水冷', 'NB'] },
  { symbol: 'IX0031', name: '通信網路（低軌衛星/CPO）', matchKeywords: ['通信網路', 'CPO', '矽光子', '光通訊', '網通', '低軌衛星', '交換器', '光纖'] },
  { symbol: 'IX0030', name: '光電', matchKeywords: ['光電', '面板', 'LED', '光學', '鏡頭'] },
  { symbol: 'IX0033', name: '電子通路', matchKeywords: ['電子通路', 'IC通路', '通路', '半導體通路'] },
  { symbol: 'IX0035', name: '其他電子', matchKeywords: ['其他電子', '設備', '廠務', '自動化', '機器人'] },
  { symbol: 'IX0017', name: '電機機械', matchKeywords: ['電機機械', '重電', '電網', '儲能', '工具機', '變壓器'] },
  { symbol: 'IX0037', name: '航運', matchKeywords: ['航運', '海運', '航空', '貨櫃', '散裝'] },
  { symbol: 'IX0012', name: '塑膠', matchKeywords: ['塑膠', '塑化'] },
  { symbol: 'IX0024', name: '鋼鐵', matchKeywords: ['鋼鐵', '不鏽鋼'] },
];

const FUGLE_SECTOR_CACHE_TTL_MS = 3 * 60 * 1000;
let fugleSectorCache: { fetchedAt: number; sectors: FugleSectorQuote[] } | null = null;

/**
 * 並行查詢富果 Fugle MarketData v1.0 官方上市 12 大主流類股即時指數漲跌幅（每 3 分鐘快取一次）
 * 若未設定 FUGLE_API_KEY 或全數查詢失敗則回傳 null，供上層退回選股池統計
 */
export async function fetchFugleSectorIndices(force = false): Promise<FugleSectorQuote[] | null> {
  const fugleKey = (process.env.FUGLE_API_KEY || '').trim();
  if (!fugleKey) {
    return null;
  }

  const now = Date.now();
  if (!force && fugleSectorCache && now - fugleSectorCache.fetchedAt < FUGLE_SECTOR_CACHE_TTL_MS) {
    return fugleSectorCache.sectors;
  }

  const { fetchWithTimeout, safeParseJsonResponse } = getDeps();

  const settled = await Promise.all(
    FUGLE_CORE_SECTORS.map(async (sec): Promise<FugleSectorQuote | null> => {
      try {
        const url = `https://api.fugle.tw/marketdata/v1.0/stock/intraday/quote/${sec.symbol}`;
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
        if (!res.ok) return null;

        const d = await safeParseJsonResponse(res, `Fugle-Sector-${sec.symbol}`);
        if (!d || typeof d !== 'object') return null;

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
        if (price <= 0) return null;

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

        return {
          symbol: sec.symbol,
          name: sec.name,
          price: Number(price.toFixed(2)),
          prevClose: Number(prevClose.toFixed(2)),
          change,
          changePercent,
          matchKeywords: sec.matchKeywords,
        };
      } catch {
        return null;
      }
    })
  );

  const validSectors = settled.filter((item): item is FugleSectorQuote => item !== null);
  if (validSectors.length > 0) {
    fugleSectorCache = { fetchedAt: now, sectors: validSectors };
    return validSectors;
  }

  return fugleSectorCache ? fugleSectorCache.sectors : null;
}

export async function fetchRealtimeTWSEIndices(): Promise<{
  taiex: MarketIndexItem | null;
  tpex: MarketIndexItem | null;
  isPreOpen: boolean;
}> {
  const { getTaipeiMarketStatus, fetchWithTimeout, safeParseJsonResponse } = getDeps();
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
export function parseYahooQuoteNumber(html: string, key: string): number | null {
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

export async function fetchYahooTaiwanIndexFutures(): Promise<MarketIndexItem | null> {
  const { fetchWithTimeout } = getDeps();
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

// 3. Fetch US Major Indices + Cross-Market Risk Indicators (VIX / US10Y / BTC-USD) from Yahoo Finance
export async function fetchUSMarketData(): Promise<{
  dow: USMarketItem | null;
  nasdaq: USMarketItem | null;
  sox: USMarketItem | null;
  tsm: USMarketItem | null;
  vix: USMarketItem | null;
  tnx: USMarketItem | null;
  btc: USMarketItem | null;
}> {
  const { fetchWithTimeout, safeParseJsonResponse } = getDeps();
  const symbolMap: Record<string, { symbol: string; name: string }> = {
    '^DJI': { symbol: '^DJI', name: '道瓊工業' },
    '^IXIC': { symbol: '^IXIC', name: '那斯達克' },
    '^SOX': { symbol: '^SOX', name: '費城半導體' },
    TSM: { symbol: 'TSM', name: '台積電 ADR' },
    '^VIX': { symbol: '^VIX', name: 'VIX 恐慌指數' },
    '^TNX': { symbol: '^TNX', name: '美國10年債殖利率' },
    'BTC-USD': { symbol: 'BTC-USD', name: '比特幣 (BTC)' },
  };

  const results: Record<string, USMarketItem | null> = {
    dow: null,
    nasdaq: null,
    sox: null,
    tsm: null,
    vix: null,
    tnx: null,
    btc: null,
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
        const prevClose =
          closes.length >= 2
            ? closes[closes.length - 2]
            : typeof meta.chartPreviousClose === 'number' && meta.chartPreviousClose > 0
            ? meta.chartPreviousClose
            : closes[0];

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

        if (key === '^VIX') {
          item.isHighRisk = item.price >= 25 || item.changePercent >= 15;
          results.vix = item;
        } else if (key === '^TNX') {
          results.tnx = item;
        } else if (key === 'BTC-USD') {
          item.isExtremeMove = Math.abs(item.changePercent) >= 5;
          results.btc = item;
        } else if (key === '^DJI') results.dow = item;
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
    vix: USMarketItem | null;
    tnx: USMarketItem | null;
    btc: USMarketItem | null;
  };
}

// 3.5 Fetch Foreign Investors TX Futures Net Open Interest from FinMind (TaiwanFuturesInstitutionalInvestors)
let taifexForeignOICache: { fetchedAt: number; data: TaifexForeignNetOI | null } | null = null;
const TAIFEX_OI_CACHE_TTL_MS = 15 * 60 * 1000;

export async function fetchTaifexForeignNetOI(force = false): Promise<TaifexForeignNetOI | null> {
  const now = Date.now();
  if (!force && taifexForeignOICache && now - taifexForeignOICache.fetchedAt < TAIFEX_OI_CACHE_TTL_MS) {
    return taifexForeignOICache.data;
  }

  const { fetchWithTimeout, safeParseJsonResponse } = getDeps();
  try {
    const d14 = new Date();
    d14.setDate(d14.getDate() - 14);
    const startDate = d14.toISOString().split('T')[0];
    const url = `https://api.finmindtrade.com/api/v4/data?dataset=TaiwanFuturesInstitutionalInvestors&data_id=TX&start_date=${startDate}&token=${FINMIND_TOKEN}`;
    const res = await fetchWithTimeout(url, {}, 6000);
    if (res.ok) {
      const json = await safeParseJsonResponse(res, 'FinMind-TX-ForeignOI');
      const rows = Array.isArray(json?.data) ? json.data : [];
      const foreignRows = rows
        .filter((r: any) => {
          const name = String(r?.institutional_investors || '').trim();
          return (
            name === 'Foreign_Investors' ||
            name.toLowerCase().includes('foreign') ||
            name.includes('外資')
          );
        })
        .sort((a: any, b: any) => String(a?.date || '').localeCompare(String(b?.date || '')));

      const parsedRows: Array<{ date: string; netOI: number; longOI?: number; shortOI?: number }> = [];
      for (const r of foreignRows) {
        const date = String(r?.date || '').trim();
        if (!date) continue;
        const explicitNet =
          r?.open_interest_net !== undefined && r?.open_interest_net !== null
            ? Number(r.open_interest_net)
            : NaN;
        const longOI = Number(r?.long_open_interest_balance_volume);
        const shortOI = Number(r?.short_open_interest_balance_volume);
        let netOI: number | null = null;
        if (!isNaN(explicitNet)) {
          netOI = Math.round(explicitNet);
        } else if (!isNaN(longOI) && !isNaN(shortOI)) {
          netOI = Math.round(longOI - shortOI);
        }
        if (netOI !== null) {
          parsedRows.push({
            date,
            netOI,
            longOI: !isNaN(longOI) ? Math.round(longOI) : undefined,
            shortOI: !isNaN(shortOI) ? Math.round(shortOI) : undefined,
          });
        }
      }

      if (parsedRows.length > 0) {
        const latest = parsedRows[parsedRows.length - 1];
        const prev = parsedRows.length >= 2 ? parsedRows[parsedRows.length - 2] : null;
        const dailyChange = prev ? latest.netOI - prev.netOI : 0;
        const result: TaifexForeignNetOI = {
          date: latest.date,
          netOI: latest.netOI,
          dailyChange,
          longOI: latest.longOI,
          shortOI: latest.shortOI,
        };
        taifexForeignOICache = { fetchedAt: now, data: result };
        return result;
      }
    }
  } catch (err: any) {
    console.warn('[TaifexForeignOI] Failed to fetch FinMind TX open interest:', err?.message || err);
  }

  return taifexForeignOICache ? taifexForeignOICache.data : null;
}

// 4. Fetch TWSE Official Daily Institutional Fund Summary (BFI82U)
export async function fetchTWSEInstitutionalSummary(): Promise<InstitutionalSummary> {
  const { fetchWithTimeout, safeParseJsonResponse } = getDeps();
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
export function generateMorningReport(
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

// =========================================================================
// 5.5 盤後 17:35 完稿閘門 + 免費上市漲跌家數與等權類股寬度 (v5.1.0)
// =========================================================================

/**
 * 嚴格以台北時間 (Asia/Taipei) 判斷目前證交所資料結算狀態：
 * - 週一至週五 09:00–13:29 → 'INTRADAY'（盤中即時）
 * - 週一至週五 13:30–17:34 → 'SETTLING'（盤後結算中，證交所收盤資料將於 17:35 定稿）
 * - 週一至週五 17:35 後、00:00–08:59 或週末 → 'SETTLED'（已定稿）
 */
export function getTaipeiFeedSettlementState(now: Date = new Date()): {
  status: FeedSettlementStatus;
  taipeiDate: string;
} {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Taipei',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(now);

  const getPart = (type: string) => parts.find((p) => p.type === type)?.value || '';
  const year = getPart('year');
  const month = getPart('month');
  const day = getPart('day');
  const weekday = getPart('weekday');
  const rawHour = parseInt(getPart('hour'), 10);
  const hour = rawHour === 24 ? 0 : isNaN(rawHour) ? 0 : rawHour;
  const minute = parseInt(getPart('minute'), 10) || 0;

  const taipeiDate = `${year}-${month}-${day}`;
  const isWeekday = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'].includes(weekday);
  const minutes = hour * 60 + minute;

  let status: FeedSettlementStatus = 'SETTLED';
  if (isWeekday) {
    if (minutes >= 9 * 60 && minutes <= 13 * 60 + 29) {
      status = 'INTRADAY';
    } else if (minutes >= 13 * 60 + 30 && minutes <= 17 * 60 + 34) {
      status = 'SETTLING';
    } else {
      status = 'SETTLED';
    }
  }

  return { status, taipeiDate };
}

let diskStockInfoCache: Map<string, { name: string; industry: string; type?: string }> | null = null;

function resolveStockInfoMap(): Map<string, { name: string; industry: string; type?: string }> {
  const fromDeps = marketDeps?.getStockInfoMap?.();
  if (fromDeps && fromDeps.size > 0) {
    return fromDeps;
  }
  if (diskStockInfoCache && diskStockInfoCache.size > 0) {
    return diskStockInfoCache;
  }
  const map = new Map<string, { name: string; industry: string; type?: string }>();
  try {
    const cacheFile = path.join(process.cwd(), '.cached_stock_info.json');
    if (fs.existsSync(cacheFile)) {
      const raw = fs.readFileSync(cacheFile, 'utf-8');
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        for (const [code, item] of Object.entries(parsed)) {
          if (item && typeof item === 'object') {
            const rec = item as { name?: string; industry?: string; type?: string };
            map.set(code, {
              name: String(rec.name || ''),
              industry: String(rec.industry || ''),
              type: rec.type ? String(rec.type) : undefined,
            });
          }
        }
      }
    }
  } catch (err) {
    console.warn('[MarketBreadth] Failed to read .cached_stock_info.json:', err);
  }
  if (map.size > 0) {
    diskStockInfoCache = map;
  }
  return map;
}

function parseTwseRocDateToIso(rawDate: unknown): string | null {
  const str = String(rawDate ?? '').trim();
  if (!str) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(str)) return str;
  const digits = str.replace(/\D/g, '');
  if (digits.length === 7) {
    const year = parseInt(digits.slice(0, 3), 10) + 1911;
    const mm = digits.slice(3, 5);
    const dd = digits.slice(5, 7);
    if (year >= 2000 && year <= 2100) {
      return `${year}-${mm}-${dd}`;
    }
  } else if (digits.length === 6) {
    const year = parseInt(digits.slice(0, 2), 10) + 1911;
    const mm = digits.slice(2, 4);
    const dd = digits.slice(4, 6);
    if (year >= 1980 && year <= 2100) {
      return `${year}-${mm}-${dd}`;
    }
  } else if (digits.length === 8) {
    return `${digits.slice(0, 4)}-${digits.slice(4, 6)}-${digits.slice(6, 8)}`;
  }
  return null;
}

let marketBreadthCache: {
  data: MarketBreadthSummary;
  expireAt: number;
  cachedStatus: FeedSettlementStatus;
} | null = null;

/**
 * 免費抓取證交所上市個股日收盤行情 (STOCK_DAY_ALL)，計算普通股漲跌家數與等權類股寬度
 * 失敗或逾時（8 秒）一律捕捉並回傳 null，絕不阻塞 getMarketOverview()
 */
export async function fetchTWSEMarketBreadth(force = false): Promise<MarketBreadthSummary | null> {
  const { fetchWithTimeout, safeParseJsonResponse } = getDeps();
  const settlementState = getTaipeiFeedSettlementState();
  const now = Date.now();

  // 若跨過 17:35 由 SETTLING 進入 SETTLED 且快取仍是舊日期，立即重抓以取得定稿資料
  const crossedToSettled = Boolean(
    marketBreadthCache &&
      marketBreadthCache.cachedStatus === 'SETTLING' &&
      settlementState.status === 'SETTLED' &&
      marketBreadthCache.data.asOfDate !== settlementState.taipeiDate
  );

  if (!force && !crossedToSettled && marketBreadthCache && now < marketBreadthCache.expireAt) {
    return {
      ...marketBreadthCache.data,
      settlementStatus: settlementState.status,
    };
  }

  try {
    const url = 'https://openapi.twse.com.tw/v1/exchangeReport/STOCK_DAY_ALL';
    const res = await fetchWithTimeout(
      url,
      {
        headers: {
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
          Accept: 'application/json',
        },
      },
      8000
    );

    if (!res.ok) {
      return null;
    }

    const rows = await safeParseJsonResponse<any[]>(res, 'TWSE-OpenAPI-STOCK_DAY_ALL');
    if (!Array.isArray(rows) || rows.length === 0) {
      return null;
    }

    const stockInfoMap = resolveStockInfoMap();

    let asOfDate = '';
    let up = 0;
    let down = 0;
    let flat = 0;
    let untraded = 0;

    const sectorAgg = new Map<
      string,
      { up: number; down: number; flat: number; sumChangePct: number; count: number }
    >();

    for (const row of rows) {
      if (!asOfDate) {
        const parsedDate = parseTwseRocDateToIso(row?.Date);
        if (parsedDate) {
          asOfDate = parsedDate;
        }
      }

      const code = String(row?.Code ?? '').trim();
      // 僅保留長度恰好 4 碼、純數字且非 0 開頭的普通股（排除 00xx ETF、特別股、權證）
      if (!/^[1-9]\d{3}$/.test(code)) {
        continue;
      }

      const closeStr = String(row?.ClosingPrice ?? '').replace(/,/g, '').trim();
      const changeStr = String(row?.Change ?? '').replace(/,/g, '').trim();

      if (closeStr === '' || changeStr === '') {
        untraded++;
        continue;
      }

      const close = Number(closeStr);
      const change = Number(changeStr);

      if (isNaN(close) || isNaN(change) || close <= 0) {
        untraded++;
        continue;
      }

      if (change > 0) up++;
      else if (change < 0) down++;
      else flat++;

      const prevClose = close - change;
      if (prevClose > 0) {
        const changePct = (change / prevClose) * 100;
        const info = stockInfoMap.get(code);
        const industry = String(info?.industry || '').trim();
        if (industry) {
          const bucket = sectorAgg.get(industry) || {
            up: 0,
            down: 0,
            flat: 0,
            sumChangePct: 0,
            count: 0,
          };
          if (change > 0) bucket.up++;
          else if (change < 0) bucket.down++;
          else bucket.flat++;
          bucket.sumChangePct += changePct;
          bucket.count++;
          sectorAgg.set(industry, bucket);
        }
      }
    }

    const total = up + down + flat;
    if (total === 0) {
      return null;
    }

    const upRatio = Number(((up / total) * 100).toFixed(1));
    const sectorList: SectorBreadthItem[] = [];
    for (const [industry, agg] of sectorAgg.entries()) {
      if (agg.count < 3) continue;
      sectorList.push({
        industry,
        up: agg.up,
        down: agg.down,
        flat: agg.flat,
        avgChangePct: Number((agg.sumChangePct / agg.count).toFixed(2)),
      });
    }

    const sortedDesc = [...sectorList].sort((a, b) => {
      if (b.avgChangePct !== a.avgChangePct) return b.avgChangePct - a.avgChangePct;
      return b.up - b.down - (a.up - a.down);
    });
    const topSectors = sortedDesc.slice(0, 3);
    const bottomSectors = [...sortedDesc].reverse().slice(0, 3);

    const resolvedDate = asOfDate || settlementState.taipeiDate;
    const summary: MarketBreadthSummary = {
      asOfDate: resolvedDate,
      settlementStatus: settlementState.status,
      up,
      down,
      flat,
      total,
      untraded,
      upRatio,
      topSectors,
      bottomSectors,
      divergenceAlert: null,
      source: '臺灣證券交易所 OpenAPI',
    };

    // 快取閘門：已定稿且為今日資料快取 60 分鐘；盤後結算中 (13:30–17:34) 或尚未更新至今日則縮短為 5 分鐘
    const ttlMs =
      settlementState.status === 'SETTLED' && resolvedDate === settlementState.taipeiDate
        ? 60 * 60 * 1000
        : 5 * 60 * 1000;

    marketBreadthCache = {
      data: summary,
      expireAt: now + ttlMs,
      cachedStatus: settlementState.status,
    };

    return summary;
  } catch (err: any) {
    console.warn('[MarketBreadth] Failed to fetch TWSE STOCK_DAY_ALL:', err?.message || err);
    return null;
  }
}

function resolveLatestTaiexDate(
  taiex: MarketIndexItem | null,
  marketStatus: { dateString: string; isWeekday: boolean; timeInMinutes: number }
): string {
  const updateStr = String(taiex?.updateTime || '').trim();
  const explicitDateMatch = updateStr.match(/^(\d{4}-\d{2}-\d{2})/);
  if (explicitDateMatch) {
    return explicitDateMatch[1];
  }

  // 若 updateTime 僅含時間（例如 Yahoo 報價），依台北時間推算最新一個交易日日期
  const [y, m, d] = marketStatus.dateString.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  const dow = dt.getUTCDay(); // 0=Sun, 6=Sat
  if (dow === 6) {
    dt.setUTCDate(dt.getUTCDate() - 1);
  } else if (dow === 0) {
    dt.setUTCDate(dt.getUTCDate() - 2);
  } else if (marketStatus.timeInMinutes < 9 * 60) {
    dt.setUTCDate(dt.getUTCDate() - (dow === 1 ? 3 : 1));
  }
  return dt.toISOString().split('T')[0];
}

// 6. Get or Refresh Market Overview with 15-second cache (and rapid invalidation during 08:40~09:10 open transition)
export async function getMarketOverview(force = false): Promise<MarketOverviewResponse> {
  const { getTaipeiMarketStatus } = getDeps();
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

  // 臺灣證券交易所官方即時 API (tse_t00.tw|otc_o00.tw) + Yahoo WTX& + US Market + TWSE 漲跌家數與類股寬度
  const [twseRes, wtxRes, usRes, breadthRes] = await Promise.allSettled([
    fetchRealtimeTWSEIndices(),
    fetchYahooTaiwanIndexFutures(),
    fetchUSMarketData(),
    fetchTWSEMarketBreadth(force),
  ]);

  const twseIndices =
    twseRes.status === 'fulfilled'
      ? twseRes.value
      : { taiex: null, tpex: null, isPreOpen: false };
  const wtx = wtxRes.status === 'fulfilled' ? wtxRes.value : null;
  const usIndices =
    usRes.status === 'fulfilled'
      ? usRes.value
      : {
          dow: null,
          nasdaq: null,
          sox: null,
          tsm: null,
          vix: null,
          tnx: null,
          btc: null,
        };
  const rawBreadth = breadthRes.status === 'fulfilled' ? breadthRes.value : null;

  const taiex = twseIndices.taiex;
  const tpex = twseIndices.tpex;

  // 僅在 asOfDate 與最新大盤日期一致時判斷「指數與漲跌家數背離警示」
  let marketBreadth: MarketBreadthSummary | null = null;
  if (rawBreadth) {
    const taiexDate = resolveLatestTaiexDate(taiex, marketStatus);
    const taiexChangePct = taiex?.changePercent;
    let divergenceAlert: string | null = null;
    if (
      taiexDate &&
      rawBreadth.asOfDate === taiexDate &&
      typeof taiexChangePct === 'number' &&
      !isNaN(taiexChangePct)
    ) {
      if (taiexChangePct > 0.3 && rawBreadth.upRatio < 40) {
        divergenceAlert = '指數漲但多數個股跌（拉權值股）';
      } else if (taiexChangePct < -0.3 && rawBreadth.upRatio > 55) {
        divergenceAlert = '指數跌但中小型股抗跌';
      }
    }
    marketBreadth = {
      ...rawBreadth,
      divergenceAlert,
    };
  }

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
    marketBreadth,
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

export interface TaiexKeyLevelsResult {
  ma5: number;
  prevMa5: number;
  ma10: number;
  ma20: number;
  prevMa20: number;
  ma60: number;
  ma240: number;
  maxVolBar20d: TaiexMaxVolBar20d | null;
  kd9: { k: number; d: number; prevK: number; prevD: number; isKdGoldenCrossLow: boolean };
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
}

let taiexLevelsCache: { data: TaiexKeyLevelsResult; fetchedAt: number } | null = null;
const TAIEX_LEVELS_CACHE_TTL_MS = 10 * 60 * 1000;

/**
 * 輔助 1：取得加權指數關鍵均線 (5MA / 10MA / 20MA / 60MA / 240MA)、Pivot/R1/R2/S1、爆量 K 與日 KD
 * v4.6.0：海外機房優先採用 Yahoo Finance %5ETWII (range=2y, 12s timeout)，失敗才降級使用 FinMind (12s timeout)，
 * 並以 10 分鐘記憶體快取（taiexLevelsCache）保護有效數據不被偶發逾時覆蓋為現價。
 */
export async function fetchTaiexKeyLevels(
  currentPrice?: number,
  intradayTradeValueTwd?: number
): Promise<TaiexKeyLevelsResult> {
  const { getTaipeiDateString, getTaipeiMarketStatus, fetchWithTimeout, safeParseJsonResponse, calculateKD9 } = getDeps();

  // v4.6.0 10 分鐘記憶體快取：只要已快取有效均線數據 (ma20 !== ma240) 即直接復用
  if (
    taiexLevelsCache &&
    Date.now() - taiexLevelsCache.fetchedAt < TAIEX_LEVELS_CACHE_TTL_MS &&
    taiexLevelsCache.data.ma20 !== taiexLevelsCache.data.ma240
  ) {
    return taiexLevelsCache.data;
  }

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
    const marketStatus = getTaipeiMarketStatus();

    const baseCloses = bars.map((b) => b.close);
    const baseHighs = bars.map((b) => b.high);
    const baseLows = bars.map((b) => b.low);

    // 防止非盤中（週末/假日）將最新已結算收盤價重複疊加兩次
    const isSameAsLastClose =
      liveTodayPrice !== undefined && Math.abs(lastBar.close - liveTodayPrice) < 0.05;
    const shouldAppendLiveBar =
      liveTodayPrice !== undefined &&
      !isTodayCandlePresent &&
      (marketStatus.isIntradayTrading || !isSameAsLastClose);

    const maCloses = liveTodayPrice
      ? isTodayCandlePresent
        ? [...baseCloses.slice(0, -1), liveTodayPrice]
        : shouldAppendLiveBar
        ? [...baseCloses, liveTodayPrice]
        : baseCloses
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
    const ma240Slice = maCloses.slice(-240);
    const ma240 = Number((ma240Slice.reduce((a, b) => a + b, 0) / Math.max(1, ma240Slice.length)).toFixed(1));

    // v4.3.0 計算加權指數日 KD(9,3,3)
    const kd9 = calculateKD9(
      baseHighs,
      baseLows,
      baseCloses,
      shouldAppendLiveBar ? liveTodayPrice : undefined
    );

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

    // v4.3.0 近 20 個交易日最大量/最大成交額關鍵 K 棒（中線換手支撐區）
    const recent20VolBars = (settledVolBars.length >= 5 ? settledVolBars : validVolBars).slice(-20);
    let maxVolBar20d: TaiexMaxVolBar20d | null = null;
    for (const b of recent20VolBars) {
      const vol = b.volume || 0;
      if (!maxVolBar20d || vol > maxVolBar20d.volume) {
        maxVolBar20d = {
          date: b.dateStr || '',
          close: Number(b.close.toFixed(1)),
          low: Number(b.low.toFixed(1)),
          high: Number(b.high.toFixed(1)),
          volume: vol,
        };
      }
    }

    // v3.7.1 修正：盤中交易時段嚴禁拿昨日收盤量冒充今日成交量計算 volumeRatio5d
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
      ma240,
      maxVolBar20d,
      kd9,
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

  const cacheAndReturn = (computed: TaiexKeyLevelsResult): TaiexKeyLevelsResult => {
    if (computed.ma20 > 0 && computed.ma240 > 0 && computed.ma20 !== computed.ma240) {
      taiexLevelsCache = {
        data: computed,
        fetchedAt: Date.now(),
      };
    }
    return computed;
  };

  // 1. 優先使用 Yahoo Finance %5ETWII 日 K 線 (range=2y，美西機房連線快且涵蓋完整 240MA 年線，timeout 放寬至 12000ms)
  try {
    const url = 'https://query1.finance.yahoo.com/v8/finance/chart/%5ETWII?range=2y&interval=1d';
    const res = await fetchWithTimeout(url, { headers: { 'User-Agent': 'Mozilla/5.0' } }, 12000);
    if (res.ok) {
      const data = await safeParseJsonResponse(res, 'TAIEX-Klines');
      const result = data?.chart?.result?.[0];
      const quote = result?.indicators?.quote?.[0];
      const timestamps: number[] = Array.isArray(result?.timestamp) ? result.timestamp : [];
      if (quote && Array.isArray(quote.close)) {
        const bars: { close: number; high: number; low: number; volume?: number; dateStr: string }[] = [];
        for (let i = 0; i < quote.close.length; i++) {
          const c = quote.close[i];
          // 嚴格過濾 close === null / 非法空資料列
          if (c !== null && typeof c === 'number' && !isNaN(c) && c > 0) {
            const rawH = quote.high?.[i];
            const rawL = quote.low?.[i];
            const rawV = quote.volume?.[i];
            const h = rawH !== null && typeof rawH === 'number' && !isNaN(rawH) && rawH > 0 ? rawH : c;
            const l = rawL !== null && typeof rawL === 'number' && !isNaN(rawL) && rawL > 0 ? rawL : c;
            const v = rawV !== null && typeof rawV === 'number' && !isNaN(rawV) && rawV > 0 ? rawV : 0;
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
          return cacheAndReturn(computeLevelsFromBars(bars, validMetaPrice, 'SHARES'));
        }
      }
    }
  } catch (e: any) {
    console.warn('[TaiexLevels] Yahoo Finance TAIEX fetch failed, falling back to FinMind:', e?.message || e);
  }

  // 2. 備援使用 FinMind TaiwanStockPrice (data_id=TAIEX) 官方日 K（取近 385 天以涵蓋完整 240MA 年線，timeout 放寬至 12000ms）
  try {
    const d385 = new Date();
    d385.setDate(d385.getDate() - 385);
    const startDate = d385.toISOString().split('T')[0];
    const fmUrl = `https://api.finmindtrade.com/api/v4/data?dataset=TaiwanStockPrice&data_id=TAIEX&start_date=${startDate}&token=${FINMIND_TOKEN}`;
    const fmRes = await fetchWithTimeout(fmUrl, {}, 12000);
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
          return cacheAndReturn(computeLevelsFromBars(fmBars, undefined, hasMoneyCount >= 10 ? 'TWD' : 'SHARES'));
        }
      }
    }
  } catch (e: any) {
    console.warn('[TaiexLevels] FinMind TAIEX fallback failed:', e?.message || e);
  }

  // 若雙來源偶發失敗但記憶體已有前次有效均線快取，優先沿用快取，避免將所有點位覆蓋成現價
  if (taiexLevelsCache && taiexLevelsCache.data.ma20 !== taiexLevelsCache.data.ma240) {
    console.warn('[TaiexLevels] Both Yahoo & FinMind failed; serving last valid taiexLevelsCache.');
    return taiexLevelsCache.data;
  }

  const basePrice = currentPrice && currentPrice > 0 ? Number(currentPrice.toFixed(1)) : 0;
  return {
    ma5: basePrice,
    prevMa5: basePrice,
    ma10: basePrice,
    ma20: basePrice,
    prevMa20: basePrice,
    ma60: basePrice,
    ma240: basePrice,
    maxVolBar20d: null,
    kd9: { k: 50, d: 50, prevK: 50, prevD: 50, isKdGoldenCrossLow: false },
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
export async function getMarketRegime(taiexInput?: number | MarketIndexItem | null): Promise<MarketRegime> {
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
export async function fetchTwdExchangeRate(): Promise<{
  rate: number;
  prevClose: number;
  change: number;
  changePct: number;
  status: '貶值' | '升值' | '持平';
}> {
  const { fetchWithTimeout, safeParseJsonResponse } = getDeps();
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
export async function fetchMarketMarginOverview(settledDate: string): Promise<{
  marginChangeBillion: number;
  marginTotalBillion: number;
  marginChangeLots: number;
  marginTotalLots: number;
  marginMaintenanceRatio: number | null;
  marginMaintenanceDate?: string;
}> {
  const { fetchWithTimeout, safeParseJsonResponse, fetchDayMargin } = getDeps();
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
