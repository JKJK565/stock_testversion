// =========================================================================
// 台股量化波段雷達 v5.3.0 — 離線誠實回測與參數高原驗證腳本
// 1. 零 FinMind 額度消耗（Yahoo Finance 免費歷史日 K + 24h 本地快取）
// 2. 100% 重用 server/exits.ts 與 server/klineGuard.ts（與實盤完全一致）
// 3. 嚴格防前視偏差（Day t 收盤訊號 → T+1 開盤成交）+ 真實台股交易成本
// =========================================================================

import fs from 'fs';
import path from 'path';
import {
  computeInitialStopLoss,
  evaluatePositionExit,
  type ExitSignalType,
} from '../server/exits';
import {
  sanitizeAndAdjustKlines,
  type RawKlineBar,
  type SanitizedKlineBar,
} from '../server/klineGuard';

// -------------------------------------------------------------------------
// 1. 型別定義與預設常數
// -------------------------------------------------------------------------

interface StockInfoEntry {
  name: string;
  industry: string;
  type: 'twse' | 'tpex' | 'emerging' | string;
}

interface UniverseStock {
  symbol: string;
  name: string;
  industry: string;
  market: 'twse' | 'tpex';
}

interface CachedKlineFile {
  symbol: string;
  yahooSymbol: string;
  years: number;
  fetchedAt: number;
  bars: SanitizedKlineBar[];
}

interface CostConfig {
  feeDiscount: number; // 預設 0.6 (6折)
  buyFeeRate: number; // 0.001425 * feeDiscount
  sellFeeRate: number; // 0.001425 * feeDiscount
  sellTaxRate: number; // 0.003 (0.30%)
  buySlippageRate: number; // 0.001 (0.10%)
  sellSlippageRate: number; // 0.001 (0.10%)
  roundTripCostRate: number; // 約 0.00671 (0.671%)
}

interface StrategyParams {
  maxBias20: number; // %，預設 8
  minVolRatio: number; // 倍，預設 1.5
  maxUpperShadowRatio: number; // 0.40 (40%)
  cooldownDays: number; // 3 交易日
  useMarketFilter: boolean; // true = 大盤站上 20MA 才開新倉
}

interface BacktestTrade {
  symbol: string;
  name: string;
  industry: string;
  signalDate: string;
  entryDate: string;
  exitDate: string;
  entryPrice: number;
  exitPrice: number;
  initialStopPrice: number;
  effectiveStopPriceAtExit: number;
  highestPriceSinceEntry: number;
  holdingTradingDays: number;
  exitSignal: ExitSignalType;
  grossReturnPct: number;
  netReturnPct: number;
  entryYear: string;
  marketRegimeAtEntry: 'BULL' | 'BEAR';
}

interface ExitReasonStat {
  signal: ExitSignalType;
  count: number;
  sharePct: number;
  winRatePct: number;
  avgNetReturnPct: number;
}

interface YearlyStat {
  year: string;
  trades: number;
  winRatePct: number;
  expectancyPct: number;
  profitFactor: number | null;
  mddPct: number;
  twiiReturnPct: number | null;
}

interface PerformanceSummary {
  totalTrades: number;
  openPositionsAtEnd: number;
  winCount: number;
  lossCount: number;
  winRatePct: number;
  avgWinPct: number;
  avgLossPct: number;
  payoffRatio: number | null;
  expectancyPct: number;
  profitFactor: number | null;
  portfolioMddPct: number;
  portfolioCumReturnPct: number;
  avgHoldingDays: number;
  exitBreakdown: ExitReasonStat[];
  yearlyBreakdown: YearlyStat[];
}

interface ScanCellResult {
  maxBias20: number;
  minVolRatio: number;
  totalTrades: number;
  winRatePct: number;
  expectancyPct: number;
  profitFactor: number | null;
  portfolioMddPct: number;
}

interface CliOptions {
  symbols: string[] | null;
  sample: number;
  years: number;
  scan: boolean;
  maxBias20: number;
  minVolRatio: number;
  useMarketFilter: boolean;
  cost: CostConfig;
}

const DEFAULT_SAMPLE_SIZE = 40;
const DEFAULT_YEARS = 3;
const DEFAULT_SEED = 42;
const CACHE_TTL_MS = 24 * 60 * 60 * 1000; // 24 小時
const FETCH_THROTTLE_MS = 150;
const FETCH_TIMEOUT_MS = 12000;
const POSITION_WEIGHT = 0.1; // 組合回撤估算：每筆部位配置 10% 資金

const BASE_FEE_RATE = 0.001425;
const DEFAULT_FEE_DISCOUNT = 0.6;
const DEFAULT_SELL_TAX = 0.003;
const DEFAULT_SLIPPAGE = 0.001;

const ROOT_DIR = process.cwd();
const CACHE_DIR = path.join(ROOT_DIR, '.backtest_cache');
const STOCK_INFO_PATH = path.join(ROOT_DIR, '.cached_stock_info.json');
const REPORT_OUTPUT_PATH = path.join(ROOT_DIR, 'scripts', 'backtest_report.json');

// -------------------------------------------------------------------------
// 2. 工具函式（固定種子 PRNG、CLI 解析、格式化）
// -------------------------------------------------------------------------

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function deterministicShuffle<T>(items: T[], rng: () => number): T[] {
  const arr = [...items];
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function round2(n: number): number {
  return Number(n.toFixed(2));
}

function formatSignedPct(n: number): string {
  const sign = n >= 0 ? '+' : '';
  return `${sign}${n.toFixed(2)}%`;
}

function formatTaipeiDate(unixSec: number): string {
  const d = new Date(unixSec * 1000);
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Taipei',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(d);
  const y = parts.find((p) => p.type === 'year')?.value ?? '1970';
  const m = parts.find((p) => p.type === 'month')?.value ?? '01';
  const day = parts.find((p) => p.type === 'day')?.value ?? '01';
  return `${y}-${m}-${day}`;
}

function parseCliArgs(argv: string[]): CliOptions {
  let symbols: string[] | null = null;
  let sample = DEFAULT_SAMPLE_SIZE;
  let years = DEFAULT_YEARS;
  let scan = false;
  let maxBias20 = 8;
  let minVolRatio = 1.5;
  let useMarketFilter = true;

  let feeDiscount = DEFAULT_FEE_DISCOUNT;
  let sellTaxRate = DEFAULT_SELL_TAX;
  let buySlippageRate = DEFAULT_SLIPPAGE;
  let sellSlippageRate = DEFAULT_SLIPPAGE;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = argv[i + 1];

    if (arg === '--symbols' && next) {
      symbols = next
        .split(',')
        .map((s) => s.trim().toUpperCase())
        .filter(Boolean);
      i++;
    } else if (arg.startsWith('--symbols=')) {
      symbols = arg
        .slice('--symbols='.length)
        .split(',')
        .map((s) => s.trim().toUpperCase())
        .filter(Boolean);
    } else if (arg === '--sample' && next) {
      const parsed = Number.parseInt(next, 10);
      if (Number.isFinite(parsed) && parsed > 0) sample = parsed;
      i++;
    } else if (arg.startsWith('--sample=')) {
      const parsed = Number.parseInt(arg.slice('--sample='.length), 10);
      if (Number.isFinite(parsed) && parsed > 0) sample = parsed;
    } else if (arg === '--years' && next) {
      const parsed = Number.parseInt(next, 10);
      if (Number.isFinite(parsed) && parsed >= 1 && parsed <= 10) years = parsed;
      i++;
    } else if (arg.startsWith('--years=')) {
      const parsed = Number.parseInt(arg.slice('--years='.length), 10);
      if (Number.isFinite(parsed) && parsed >= 1 && parsed <= 10) years = parsed;
    } else if (arg === '--scan') {
      scan = true;
    } else if (arg === '--no-market-filter') {
      useMarketFilter = false;
    } else if (arg === '--max-bias' && next) {
      const parsed = Number(next);
      if (Number.isFinite(parsed) && parsed > 0) maxBias20 = parsed;
      i++;
    } else if (arg === '--min-vol-ratio' && next) {
      const parsed = Number(next);
      if (Number.isFinite(parsed) && parsed > 0) minVolRatio = parsed;
      i++;
    } else if (arg === '--fee-discount' && next) {
      const parsed = Number(next);
      if (Number.isFinite(parsed) && parsed >= 0) feeDiscount = parsed;
      i++;
    } else if (arg === '--tax' && next) {
      const parsed = Number(next);
      if (Number.isFinite(parsed) && parsed >= 0) sellTaxRate = parsed;
      i++;
    } else if (arg === '--slippage' && next) {
      const parsed = Number(next);
      if (Number.isFinite(parsed) && parsed >= 0) {
        buySlippageRate = parsed;
        sellSlippageRate = parsed;
      }
      i++;
    } else if (arg === '--zero-cost') {
      feeDiscount = 0;
      sellTaxRate = 0;
      buySlippageRate = 0;
      sellSlippageRate = 0;
    }
  }

  const buyFeeRate = BASE_FEE_RATE * feeDiscount;
  const sellFeeRate = BASE_FEE_RATE * feeDiscount;
  const roundTripCostRate =
    buyFeeRate + buySlippageRate + sellFeeRate + sellTaxRate + sellSlippageRate;

  return {
    symbols,
    sample,
    years,
    scan,
    maxBias20,
    minVolRatio,
    useMarketFilter,
    cost: {
      feeDiscount,
      buyFeeRate,
      sellFeeRate,
      sellTaxRate,
      buySlippageRate,
      sellSlippageRate,
      roundTripCostRate,
    },
  };
}

// -------------------------------------------------------------------------
// 3. 跨產業均勻抽樣（seed=42）與 Yahoo Finance 免費歷史資料快取
// -------------------------------------------------------------------------

function loadStockInfoMap(): Record<string, StockInfoEntry> {
  if (!fs.existsSync(STOCK_INFO_PATH)) {
    throw new Error(`找不到 ${STOCK_INFO_PATH}，無法進行跨產業抽樣。`);
  }
  const raw = fs.readFileSync(STOCK_INFO_PATH, 'utf8');
  return JSON.parse(raw) as Record<string, StockInfoEntry>;
}

function buildUniverse(options: CliOptions, stockInfoMap: Record<string, StockInfoEntry>): UniverseStock[] {
  if (options.symbols && options.symbols.length > 0) {
    return options.symbols.map((symbol) => {
      const info = stockInfoMap[symbol];
      const market: 'twse' | 'tpex' = info?.type === 'tpex' ? 'tpex' : 'twse';
      return {
        symbol,
        name: info?.name || symbol,
        industry: info?.industry || '未分類',
        market,
      };
    });
  }

  // 篩選上市 4 碼普通股（排除 00xx ETF、91xx DR 等非普通股）
  const byIndustry = new Map<string, UniverseStock[]>();
  const sortedSymbols = Object.keys(stockInfoMap).sort();

  for (const symbol of sortedSymbols) {
    const info = stockInfoMap[symbol];
    if (!info || info.type !== 'twse') continue;
    if (!/^[1-9]\d{3}$/.test(symbol) || symbol.startsWith('91')) continue;

    const industry = (info.industry || '其他').trim() || '其他';
    const list = byIndustry.get(industry) ?? [];
    list.push({
      symbol,
      name: info.name || symbol,
      industry,
      market: 'twse',
    });
    byIndustry.set(industry, list);
  }

  const rng = mulberry32(DEFAULT_SEED);
  const industries = deterministicShuffle(Array.from(byIndustry.keys()).sort(), rng);
  const shuffledBuckets = new Map<string, UniverseStock[]>();
  for (const ind of industries) {
    shuffledBuckets.set(ind, deterministicShuffle(byIndustry.get(ind) ?? [], rng));
  }

  // Round-robin 跨產業均勻抽樣
  const picked: UniverseStock[] = [];
  let round = 0;
  while (picked.length < options.sample) {
    let addedInRound = 0;
    for (const ind of industries) {
      if (picked.length >= options.sample) break;
      const bucket = shuffledBuckets.get(ind);
      if (bucket && round < bucket.length) {
        picked.push(bucket[round]);
        addedInRound++;
      }
    }
    if (addedInRound === 0) break;
    round++;
  }

  return picked;
}

function getCacheFilePath(symbol: string): string {
  const safeName = symbol.replace(/[^A-Za-z0-9_-]/g, '');
  return path.join(CACHE_DIR, `${safeName}.json`);
}

async function fetchYahooChart(yahooSymbol: string, years: number): Promise<RawKlineBar[]> {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(
    yahooSymbol
  )}?range=${years}y&interval=1d`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);

  try {
    const resp = await fetch(url, {
      signal: controller.signal,
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
        Accept: 'application/json',
      },
    });
    if (!resp.ok) {
      return [];
    }

    const json = (await resp.json()) as {
      chart?: {
        result?: Array<{
          timestamp?: number[];
          indicators?: {
            quote?: Array<{
              open?: Array<number | null>;
              high?: Array<number | null>;
              low?: Array<number | null>;
              close?: Array<number | null>;
              volume?: Array<number | null>;
            }>;
          };
        }>;
      };
    };

    const result = json?.chart?.result?.[0];
    const timestamps = result?.timestamp;
    const quote = result?.indicators?.quote?.[0];
    if (!Array.isArray(timestamps) || !quote) return [];

    const rawBars: RawKlineBar[] = [];
    for (let i = 0; i < timestamps.length; i++) {
      const ts = timestamps[i];
      const close = quote.close?.[i];
      if (!Number.isFinite(ts) || close === null || close === undefined || !Number.isFinite(close) || close <= 0) {
        continue;
      }
      rawBars.push({
        date: formatTaipeiDate(ts),
        open: quote.open?.[i] ?? close,
        high: quote.high?.[i] ?? close,
        low: quote.low?.[i] ?? close,
        close,
        volume: quote.volume?.[i] ?? 0,
      });
    }
    return rawBars;
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}

async function fetchOrLoadKlines(
  symbol: string,
  market: 'twse' | 'tpex' | 'index',
  years: number
): Promise<{ bars: SanitizedKlineBar[]; fromCache: boolean; yahooSymbol: string }> {
  if (!fs.existsSync(CACHE_DIR)) {
    fs.mkdirSync(CACHE_DIR, { recursive: true });
  }

  const cachePath = getCacheFilePath(symbol);
  if (fs.existsSync(cachePath)) {
    try {
      const cached = JSON.parse(fs.readFileSync(cachePath, 'utf8')) as CachedKlineFile;
      const isFresh = Date.now() - cached.fetchedAt < CACHE_TTL_MS;
      if (isFresh && cached.years >= years && Array.isArray(cached.bars) && cached.bars.length > 0) {
        // 仍確保經過 sanitizeAndAdjustKlines 防呆清洗
        const cleaned = sanitizeAndAdjustKlines(cached.bars, 'yahoo');
        return {
          bars: cleaned.bars,
          fromCache: true,
          yahooSymbol: cached.yahooSymbol,
        };
      }
    } catch {
      // 快取損毀時忽略並重抓
    }
  }

  const candidates =
    market === 'index'
      ? ['^TWII']
      : market === 'tpex'
      ? [`${symbol}.TWO`, `${symbol}.TW`]
      : [`${symbol}.TW`, `${symbol}.TWO`];

  for (const yahooSymbol of candidates) {
    const rawBars = await fetchYahooChart(yahooSymbol, years);
    if (rawBars.length >= 25) {
      const cleaned = sanitizeAndAdjustKlines(rawBars, 'yahoo');
      if (cleaned.bars.length >= 25) {
        const payload: CachedKlineFile = {
          symbol,
          yahooSymbol,
          years,
          fetchedAt: Date.now(),
          bars: cleaned.bars,
        };
        fs.writeFileSync(cachePath, JSON.stringify(payload), 'utf8');
        return {
          bars: cleaned.bars,
          fromCache: false,
          yahooSymbol,
        };
      }
    }
  }

  return { bars: [], fromCache: false, yahooSymbol: candidates[0] };
}

// -------------------------------------------------------------------------
// 4. 嚴格防前視偏差模擬引擎（No Look-ahead）
// -------------------------------------------------------------------------

interface MarketRegimeTable {
  dates: string[];
  closes: number[];
  regimeByDate: Map<string, 'BULL' | 'BEAR'>;
}

function buildMarketRegimeTable(twiiBars: SanitizedKlineBar[]): MarketRegimeTable {
  const dates: string[] = [];
  const closes: number[] = [];
  const regimeByDate = new Map<string, 'BULL' | 'BEAR'>();

  let sum20 = 0;
  for (let i = 0; i < twiiBars.length; i++) {
    const b = twiiBars[i];
    dates.push(b.date);
    closes.push(b.close);
    sum20 += b.close;
    if (i >= 20) {
      sum20 -= twiiBars[i - 20].close;
    }
    if (i >= 19) {
      const ma20 = sum20 / 20;
      regimeByDate.set(b.date, b.close >= ma20 ? 'BULL' : 'BEAR');
    } else {
      regimeByDate.set(b.date, 'BEAR');
    }
  }

  return { dates, closes, regimeByDate };
}

function lookupMarketRegime(table: MarketRegimeTable, date: string): 'BULL' | 'BEAR' {
  const direct = table.regimeByDate.get(date);
  if (direct) return direct;

  // 若當日缺大盤資料，只允許向前尋找最近已知交易日（絕不可向後看）
  let lo = 0;
  let hi = table.dates.length - 1;
  let best = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (table.dates[mid] <= date) {
      best = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  if (best >= 0) {
    return table.regimeByDate.get(table.dates[best]) ?? 'BEAR';
  }
  return 'BEAR';
}

function computeSimpleMean(values: number[], endIdx: number, window: number): number {
  let sum = 0;
  for (let i = endIdx - window + 1; i <= endIdx; i++) {
    sum += values[i];
  }
  return sum / window;
}

function simulateSingleStock(
  stock: UniverseStock,
  bars: SanitizedKlineBar[],
  marketTable: MarketRegimeTable,
  params: StrategyParams,
  cost: CostConfig
): { trades: BacktestTrade[]; openAtEnd: number } {
  const trades: BacktestTrade[] = [];
  if (bars.length < 30) return { trades, openAtEnd: 0 };

  const closes = bars.map((b) => b.close);
  const volumes = bars.map((b) => b.volume);

  let cooldownUntilIdx = 0;
  let openAtEnd = 0;

  // Day t 收盤評估（嚴格只使用 0..t 資料），訊號觸發後於 t+1 開盤建倉
  let t = 20;
  while (t < bars.length - 1) {
    if (t < cooldownUntilIdx) {
      t++;
      continue;
    }

    const bar = bars[t];
    if (bar.close <= 0 || bar.volume <= 0) {
      t++;
      continue;
    }

    const regime = lookupMarketRegime(marketTable, bar.date);
    if (params.useMarketFilter && regime !== 'BULL') {
      t++;
      continue;
    }

    const ma5 = computeSimpleMean(closes, t, 5);
    const ma10 = computeSimpleMean(closes, t, 10);
    const ma20 = computeSimpleMean(closes, t, 20);
    if (ma20 <= 0) {
      t++;
      continue;
    }

    // 1. 多頭排列且收盤站上 MA5/MA10/MA20
    const isBullishAlignment = bar.close > ma5 && ma5 > ma10 && ma10 > ma20;
    if (!isBullishAlignment) {
      t++;
      continue;
    }

    // 2. 20MA 乖離率 <= maxBias20 (%)
    const bias20Pct = ((bar.close - ma20) / ma20) * 100;
    if (bias20Pct < 0 || bias20Pct > params.maxBias20) {
      t++;
      continue;
    }

    // 3. 當日量比 >= minVolRatio（以前 5 日均量 t-5..t-1 為基準，避免自我稀釋）
    const prevAvgVol5 = computeSimpleMean(volumes, t - 1, 5);
    if (prevAvgVol5 <= 0) {
      t++;
      continue;
    }
    const volRatio = bar.volume / prevAvgVol5;
    if (volRatio < params.minVolRatio) {
      t++;
      continue;
    }

    // 4. 非長上影線避雷針（上影線佔全天振幅 <= 40%）
    const candleRange = bar.high - bar.low;
    const upperShadow = bar.high - Math.max(bar.open, bar.close);
    const upperShadowRatio = candleRange > 0 ? upperShadow / candleRange : 0;
    if (upperShadowRatio > params.maxUpperShadowRatio) {
      t++;
      continue;
    }

    // --- 進場：嚴格執行 T+1 開盤成交 ---
    const entryIdx = t + 1;
    const entryBar = bars[entryIdx];
    const entryPrice = entryBar.open;
    if (!Number.isFinite(entryPrice) || entryPrice <= 0) {
      t++;
      continue;
    }

    // 建倉當日呼叫 Phase 2 統一初始停損（使用已知之 Day t 20MA，絕無前視偏差）
    const initialStopPrice = computeInitialStopLoss({
      price: entryPrice,
      ma20,
    });

    let highestPriceSinceEntry = Math.max(entryPrice, entryBar.high);
    let exited = false;
    let exitIdx = bars.length - 1;

    // 逐日收盤呼叫 Phase 2 evaluatePositionExit()
    for (let d = entryIdx; d < bars.length; d++) {
      const curBar = bars[d];
      if (curBar.high > highestPriceSinceEntry) {
        highestPriceSinceEntry = curBar.high;
      }

      const holdingTradingDays = d - entryIdx + 1;
      const evalRes = evaluatePositionExit({
        entryPrice,
        currentPrice: curBar.close,
        highestPriceSinceEntry,
        initialStopPrice,
        holdingTradingDays,
      });

      if (evalRes.exitSignal !== 'NONE') {
        // 平倉價格：隔日開盤與當日收盤取保守較差價（較低者）
        const hasNextDay = d + 1 < bars.length && bars[d + 1].open > 0;
        const exitPrice = hasNextDay
          ? Math.min(curBar.close, bars[d + 1].open)
          : curBar.close;
        exitIdx = hasNextDay ? d + 1 : d;
        const exitDate = bars[exitIdx].date;

        const effectiveEntry = entryPrice * (1 + cost.buyFeeRate + cost.buySlippageRate);
        const effectiveExit =
          exitPrice * (1 - cost.sellFeeRate - cost.sellTaxRate - cost.sellSlippageRate);
        const grossReturnPct = ((exitPrice - entryPrice) / entryPrice) * 100;
        const netReturnPct = ((effectiveExit - effectiveEntry) / effectiveEntry) * 100;

        trades.push({
          symbol: stock.symbol,
          name: stock.name,
          industry: stock.industry,
          signalDate: bar.date,
          entryDate: entryBar.date,
          exitDate,
          entryPrice: round2(entryPrice),
          exitPrice: round2(exitPrice),
          initialStopPrice,
          effectiveStopPriceAtExit: evalRes.effectiveStopPrice,
          highestPriceSinceEntry: round2(highestPriceSinceEntry),
          holdingTradingDays,
          exitSignal: evalRes.exitSignal,
          grossReturnPct: round2(grossReturnPct),
          netReturnPct: round2(netReturnPct),
          entryYear: entryBar.date.slice(0, 4),
          marketRegimeAtEntry: regime,
        });

        exited = true;
        // 強制 3 個交易日冷卻期
        cooldownUntilIdx = exitIdx + params.cooldownDays;
        t = exitIdx;
        break;
      }
    }

    if (!exited) {
      openAtEnd++;
      break;
    }
  }

  return { trades, openAtEnd };
}

// -------------------------------------------------------------------------
// 5. 績效指標、年度拆解與出場分佈統計
// -------------------------------------------------------------------------

function computePortfolioCurveMetrics(trades: BacktestTrade[]): {
  mddPct: number;
  cumReturnPct: number;
} {
  if (trades.length === 0) {
    return { mddPct: 0, cumReturnPct: 0 };
  }

  const ordered = [...trades].sort((a, b) => {
    const cmp = a.exitDate.localeCompare(b.exitDate);
    return cmp !== 0 ? cmp : a.entryDate.localeCompare(b.entryDate);
  });

  let equity = 1.0;
  let peak = 1.0;
  let maxDrawdown = 0;

  for (const tr of ordered) {
    const delta = (tr.netReturnPct / 100) * POSITION_WEIGHT;
    equity = Math.max(0.01, equity * (1 + delta));
    if (equity > peak) {
      peak = equity;
    }
    const dd = ((peak - equity) / peak) * 100;
    if (dd > maxDrawdown) {
      maxDrawdown = dd;
    }
  }

  return {
    mddPct: round2(maxDrawdown),
    cumReturnPct: round2((equity - 1) * 100),
  };
}

function computeTwiiStats(
  twiiBars: SanitizedKlineBar[],
  startDate?: string,
  endDate?: string
): { returnPct: number | null; mddPct: number | null } {
  const filtered = twiiBars.filter((b) => {
    if (startDate && b.date < startDate) return false;
    if (endDate && b.date > endDate) return false;
    return true;
  });
  if (filtered.length < 2) {
    return { returnPct: null, mddPct: null };
  }

  const first = filtered[0].close;
  const last = filtered[filtered.length - 1].close;
  const returnPct = round2(((last - first) / first) * 100);

  let peak = filtered[0].close;
  let maxDd = 0;
  for (const b of filtered) {
    if (b.close > peak) peak = b.close;
    const dd = ((peak - b.close) / peak) * 100;
    if (dd > maxDd) maxDd = dd;
  }

  return { returnPct, mddPct: round2(maxDd) };
}

function summarizePerformance(
  trades: BacktestTrade[],
  openPositionsAtEnd: number,
  twiiBars: SanitizedKlineBar[]
): PerformanceSummary {
  const totalTrades = trades.length;
  const wins = trades.filter((t) => t.netReturnPct > 0);
  const losses = trades.filter((t) => t.netReturnPct <= 0);

  const winRatePct = totalTrades > 0 ? round2((wins.length / totalTrades) * 100) : 0;
  const avgWinPct =
    wins.length > 0 ? round2(wins.reduce((s, t) => s + t.netReturnPct, 0) / wins.length) : 0;
  const avgLossPct =
    losses.length > 0 ? round2(losses.reduce((s, t) => s + t.netReturnPct, 0) / losses.length) : 0;
  const payoffRatio = avgLossPct < 0 ? round2(avgWinPct / Math.abs(avgLossPct)) : null;

  const totalNetSum = trades.reduce((s, t) => s + t.netReturnPct, 0);
  const expectancyPct = totalTrades > 0 ? round2(totalNetSum / totalTrades) : 0;

  const grossProfitSum = wins.reduce((s, t) => s + t.netReturnPct, 0);
  const grossLossAbs = Math.abs(losses.reduce((s, t) => s + t.netReturnPct, 0));
  const profitFactor = grossLossAbs > 0 ? round2(grossProfitSum / grossLossAbs) : null;

  const avgHoldingDays =
    totalTrades > 0
      ? round2(trades.reduce((s, t) => s + t.holdingTradingDays, 0) / totalTrades)
      : 0;

  const curve = computePortfolioCurveMetrics(trades);

  // 出場原因分佈
  const exitTypes: ExitSignalType[] = [
    'HARD_STOP',
    'BREAKEVEN_STOP',
    'TRAILING_STOP',
    'TIME_STOP',
  ];
  const exitBreakdown: ExitReasonStat[] = exitTypes.map((sig) => {
    const group = trades.filter((t) => t.exitSignal === sig);
    const groupWins = group.filter((t) => t.netReturnPct > 0);
    return {
      signal: sig,
      count: group.length,
      sharePct: totalTrades > 0 ? round2((group.length / totalTrades) * 100) : 0,
      winRatePct: group.length > 0 ? round2((groupWins.length / group.length) * 100) : 0,
      avgNetReturnPct:
        group.length > 0
          ? round2(group.reduce((s, t) => s + t.netReturnPct, 0) / group.length)
          : 0,
    };
  });

  // 年度拆解（涵蓋資料內出現之所有年份，並確保 2024 / 2025 / 2026 順序呈現）
  const yearSet = new Set<string>();
  for (const b of twiiBars) {
    yearSet.add(b.date.slice(0, 4));
  }
  for (const t of trades) {
    yearSet.add(t.entryYear);
  }
  const years = Array.from(yearSet).sort();

  const yearlyBreakdown: YearlyStat[] = years.map((year) => {
    const yTrades = trades.filter((t) => t.entryYear === year);
    const yWins = yTrades.filter((t) => t.netReturnPct > 0);
    const yLosses = yTrades.filter((t) => t.netReturnPct <= 0);
    const yWinRate = yTrades.length > 0 ? round2((yWins.length / yTrades.length) * 100) : 0;
    const yExpectancy =
      yTrades.length > 0
        ? round2(yTrades.reduce((s, t) => s + t.netReturnPct, 0) / yTrades.length)
        : 0;
    const yProfit = yWins.reduce((s, t) => s + t.netReturnPct, 0);
    const yLossAbs = Math.abs(yLosses.reduce((s, t) => s + t.netReturnPct, 0));
    const yPf = yLossAbs > 0 ? round2(yProfit / yLossAbs) : null;
    const yCurve = computePortfolioCurveMetrics(yTrades);
    const yTwii = computeTwiiStats(twiiBars, `${year}-01-01`, `${year}-12-31`);

    return {
      year,
      trades: yTrades.length,
      winRatePct: yWinRate,
      expectancyPct: yExpectancy,
      profitFactor: yPf,
      mddPct: yCurve.mddPct,
      twiiReturnPct: yTwii.returnPct,
    };
  });

  return {
    totalTrades,
    openPositionsAtEnd,
    winCount: wins.length,
    lossCount: losses.length,
    winRatePct,
    avgWinPct,
    avgLossPct,
    payoffRatio,
    expectancyPct,
    profitFactor,
    portfolioMddPct: curve.mddPct,
    portfolioCumReturnPct: curve.cumReturnPct,
    avgHoldingDays,
    exitBreakdown,
    yearlyBreakdown,
  };
}

function runPortfolioBacktest(
  loadedStocks: Array<{ stock: UniverseStock; bars: SanitizedKlineBar[] }>,
  marketTable: MarketRegimeTable,
  twiiBars: SanitizedKlineBar[],
  params: StrategyParams,
  cost: CostConfig
): { trades: BacktestTrade[]; summary: PerformanceSummary } {
  const allTrades: BacktestTrade[] = [];
  let openAtEndTotal = 0;

  for (const item of loadedStocks) {
    const res = simulateSingleStock(item.stock, item.bars, marketTable, params, cost);
    allTrades.push(...res.trades);
    openAtEndTotal += res.openAtEnd;
  }

  allTrades.sort((a, b) => a.entryDate.localeCompare(b.entryDate));
  const summary = summarizePerformance(allTrades, openAtEndTotal, twiiBars);
  return { trades: allTrades, summary };
}

// -------------------------------------------------------------------------
// 6. 報表輸出與參數高原掃描
// -------------------------------------------------------------------------

function printReport(
  options: CliOptions,
  loadedStocks: Array<{ stock: UniverseStock; bars: SanitizedKlineBar[] }>,
  twiiBars: SanitizedKlineBar[],
  primary: PerformanceSummary,
  noFilter: PerformanceSummary,
  withFilter: PerformanceSummary,
  scanResults: ScanCellResult[] | null
): void {
  const startDate = twiiBars[0]?.date ?? 'N/A';
  const endDate = twiiBars[twiiBars.length - 1]?.date ?? 'N/A';
  const twiiBench = computeTwiiStats(twiiBars);
  const distinctIndustries = new Set(loadedStocks.map((x) => x.stock.industry)).size;

  console.log('\n========================================================================');
  console.log('📊 台股量化波段雷達 v5.3.0 — 離線誠實回測報告（嚴格無前視偏差）');
  console.log('========================================================================');
  console.log(
    `回測區間: ${startDate} ~ ${endDate} (約 ${options.years} 年) | 有效樣本: ${loadedStocks.length} 檔（涵蓋 ${distinctIndustries} 產業）`
  );
  console.log(
    `策略參數: maxBias20 <= ${options.maxBias20}% | minVolRatio >= ${options.minVolRatio}x | 上影線 <= 40% | 冷卻 3 日 | 大盤20MA濾網: ${
      options.useMarketFilter ? '開啟' : '關閉'
    }`
  );
  console.log(
    `交易成本: 買進手續費 ${(options.cost.buyFeeRate * 100).toFixed(4)}% + 買進滑價 ${(
      options.cost.buySlippageRate * 100
    ).toFixed(2)}% + 賣出手續費 ${(options.cost.sellFeeRate * 100).toFixed(4)}% + 證交稅 ${(
      options.cost.sellTaxRate * 100
    ).toFixed(2)}% + 賣出滑價 ${(options.cost.sellSlippageRate * 100).toFixed(
      2
    )}% = 單趟來回 ${(options.cost.roundTripCostRate * 100).toFixed(3)}%`
  );

  console.log('\n[1] 整體核心績效（已扣除完整稅費與滑價）');
  console.log('------------------------------------------------------------------------');
  console.log(
    `  總來回次數 (Round Trips) : ${primary.totalTrades} 筆（期末未平倉 ${primary.openPositionsAtEnd} 筆不計入）`
  );
  console.log(
    `  勝率 (Win Rate)          : ${primary.winRatePct.toFixed(2)}%（${primary.winCount} 勝 / ${primary.lossCount} 敗）`
  );
  console.log(
    `  平均獲利 / 平均虧損      : ${formatSignedPct(primary.avgWinPct)} / ${formatSignedPct(
      primary.avgLossPct
    )}（賺賠比 ${primary.payoffRatio !== null ? primary.payoffRatio.toFixed(2) : 'N/A'}）`
  );
  console.log(`  單筆淨期望值 (Expectancy): ${formatSignedPct(primary.expectancyPct)}`);
  console.log(
    `  獲利因子 (Profit Factor) : ${primary.profitFactor !== null ? primary.profitFactor.toFixed(2) : 'N/A'}`
  );
  console.log(
    `  組合累積報酬 / 最大回撤  : ${formatSignedPct(primary.portfolioCumReturnPct)} / -${primary.portfolioMddPct.toFixed(
      2
    )}%（以每筆 10% 倉位估算）`
  );
  console.log(`  平均持有天數             : ${primary.avgHoldingDays.toFixed(1)} 交易日`);
  console.log(
    `  同期 ^TWII 買進持有基準  : ${
      twiiBench.returnPct !== null ? formatSignedPct(twiiBench.returnPct) : 'N/A'
    }（^TWII MDD -${twiiBench.mddPct !== null ? twiiBench.mddPct.toFixed(2) : 'N/A'}%）`
  );

  console.log('\n[2] 大盤 20MA 多空濾網開關對比');
  console.log('------------------------------------------------------------------------');
  console.log('  模式             | 交易筆數 |   勝率   | 單筆期望值 | 獲利因子 |  組合MDD');
  console.log('  -----------------+----------+----------+------------+----------+----------');
  console.log(
    `  開啟大盤濾網(預設)| ${String(withFilter.totalTrades).padStart(6)}筆 | ${withFilter.winRatePct
      .toFixed(1)
      .padStart(7)}% | ${formatSignedPct(withFilter.expectancyPct).padStart(10)} | ${(
      withFilter.profitFactor !== null ? withFilter.profitFactor.toFixed(2) : 'N/A'
    ).padStart(8)} | -${withFilter.portfolioMddPct.toFixed(2).padStart(6)}%`
  );
  console.log(
    `  關閉大盤濾網(對照)| ${String(noFilter.totalTrades).padStart(6)}筆 | ${noFilter.winRatePct
      .toFixed(1)
      .padStart(7)}% | ${formatSignedPct(noFilter.expectancyPct).padStart(10)} | ${(
      noFilter.profitFactor !== null ? noFilter.profitFactor.toFixed(2) : 'N/A'
    ).padStart(8)} | -${noFilter.portfolioMddPct.toFixed(2).padStart(6)}%`
  );

  console.log('\n[3] 出場原因分佈（直接重用 server/exits.ts）');
  console.log('------------------------------------------------------------------------');
  console.log('  出場原因        |   筆數 |   佔比   |   勝率   | 平均淨報酬');
  console.log('  ----------------+--------+----------+----------+-----------');
  for (const row of primary.exitBreakdown) {
    console.log(
      `  ${row.signal.padEnd(15)} | ${String(row.count).padStart(6)} | ${row.sharePct
        .toFixed(1)
        .padStart(7)}% | ${row.winRatePct.toFixed(1).padStart(7)}% | ${formatSignedPct(
        row.avgNetReturnPct
      ).padStart(9)}`
    );
  }

  console.log('\n[4] 年度多空表現拆解（檢驗是否只在單一大牛市賺錢）');
  console.log('------------------------------------------------------------------------');
  console.log('  年份 | 交易筆數 |   勝率   | 單筆期望值 | 獲利因子 | 年度MDD  | ^TWII年度');
  console.log('  -----+----------+----------+------------+----------+----------+----------');
  for (const y of primary.yearlyBreakdown) {
    console.log(
      `  ${y.year} | ${String(y.trades).padStart(6)}筆 | ${y.winRatePct
        .toFixed(1)
        .padStart(7)}% | ${formatSignedPct(y.expectancyPct).padStart(10)} | ${(
        y.profitFactor !== null ? y.profitFactor.toFixed(2) : 'N/A'
      ).padStart(8)} | -${y.mddPct.toFixed(2).padStart(6)}% | ${
        y.twiiReturnPct !== null ? formatSignedPct(y.twiiReturnPct).padStart(9) : '      N/A'
      }`
    );
  }

  if (scanResults && scanResults.length > 0) {
    const biasList = [6, 8, 10];
    const volList = [1.2, 1.5, 2.0];

    console.log('\n[5] 3×3 參數高原掃描（期望值% / 勝率% / 交易筆數）');
    console.log('------------------------------------------------------------------------');
    console.log(
      `  maxBias20 \\ minVolRatio | ${volList
        .map((v) => `${v.toFixed(1)}x`.padStart(22))
        .join(' | ')}`
    );
    console.log(
      '  ------------------------+------------------------+------------------------+-----------------------'
    );

    for (const bias of biasList) {
      const cells = volList.map((vol) => {
        const match = scanResults.find((r) => r.maxBias20 === bias && r.minVolRatio === vol);
        if (!match) return 'N/A'.padStart(22);
        const text = `${formatSignedPct(match.expectancyPct)} / ${match.winRatePct.toFixed(
          1
        )}% / ${match.totalTrades}筆`;
        return text.padStart(22);
      });
      console.log(`  ${`<= ${bias}%`.padEnd(23)} | ${cells.join(' | ')}`);
    }

    const positiveCount = scanResults.filter(
      (r) => r.totalTrades > 0 && r.expectancyPct > 0
    ).length;
    console.log('------------------------------------------------------------------------');
    if (positiveCount >= 7) {
      console.log(
        `✅ 通過參數高原檢驗（非單點過擬合）：${positiveCount}/9 組為正期望值`
      );
    } else {
      console.log(
        `⚠️ 參數敏感度過高，疑似過擬合，不建議直接調參：僅 ${positiveCount}/9 組為正期望值`
      );
    }
  }

  console.log('\n📝 完整交易明細與統計已寫入：scripts/backtest_report.json');
  console.log('========================================================================\n');
}

// -------------------------------------------------------------------------
// 7. 主執行流程
// -------------------------------------------------------------------------

async function main(): Promise<void> {
  const startTime = Date.now();
  const options = parseCliArgs(process.argv.slice(2));

  // 零成本警告（嚴禁 0 成本假回測）
  if (
    options.cost.roundTripCostRate <= 0 ||
    options.cost.sellTaxRate <= 0 ||
    options.cost.buyFeeRate <= 0
  ) {
    console.error(
      '\x1b[31m⚠️ [警告] 偵測到交易成本參數被設為 0（手續費/證交稅/滑價未完整計入），此結果為失真之低成本回測，嚴禁直接作為實盤依據！\x1b[0m'
    );
  }

  const stockInfoMap = loadStockInfoMap();
  const universe = buildUniverse(options, stockInfoMap);

  console.log(
    `🚀 啟動離線誠實回測：樣本 ${universe.length} 檔（${
      options.symbols ? '自訂清單' : `跨產業均勻抽樣 seed=${DEFAULT_SEED}`
    }）、近 ${options.years} 年日 K${options.scan ? ' + 3×3 參數高原掃描' : ''}...`
  );

  // 1. 抓取/讀取加權指數 ^TWII
  const twiiRes = await fetchOrLoadKlines('^TWII', 'index', options.years);
  if (twiiRes.bars.length < 25) {
    throw new Error('無法取得 ^TWII 歷史日 K，請確認網路連線後重試。');
  }
  if (!twiiRes.fromCache) {
    await sleep(FETCH_THROTTLE_MS);
  }

  // 2. 抓取/讀取所有抽樣個股歷史日 K（24h 快取 + 150ms 節流）
  const loadedStocks: Array<{ stock: UniverseStock; bars: SanitizedKlineBar[] }> = [];
  let cacheHits = 0;
  let netFetches = 0;
  let failedCount = 0;

  for (let i = 0; i < universe.length; i++) {
    const stock = universe[i];
    const res = await fetchOrLoadKlines(stock.symbol, stock.market, options.years);
    if (res.fromCache) {
      cacheHits++;
    } else {
      netFetches++;
      if (i < universe.length - 1) {
        await sleep(FETCH_THROTTLE_MS);
      }
    }

    if (res.bars.length >= 30) {
      loadedStocks.push({ stock, bars: res.bars });
    } else {
      failedCount++;
    }
  }

  console.log(
    `📦 資料準備完成：有效 ${loadedStocks.length}/${universe.length} 檔（快取命中 ${cacheHits}、即時抓取 ${netFetches}、無效略過 ${failedCount}），耗時 ${(
      (Date.now() - startTime) /
      1000
    ).toFixed(1)}s`
  );

  if (loadedStocks.length === 0) {
    throw new Error('無任何有效個股歷史資料可供回測。');
  }

  const marketTable = buildMarketRegimeTable(twiiRes.bars);

  // 3. 執行主策略 + 大盤濾網開關對照
  const withFilterRun = runPortfolioBacktest(
    loadedStocks,
    marketTable,
    twiiRes.bars,
    {
      maxBias20: options.maxBias20,
      minVolRatio: options.minVolRatio,
      maxUpperShadowRatio: 0.4,
      cooldownDays: 3,
      useMarketFilter: true,
    },
    options.cost
  );

  const noFilterRun = runPortfolioBacktest(
    loadedStocks,
    marketTable,
    twiiRes.bars,
    {
      maxBias20: options.maxBias20,
      minVolRatio: options.minVolRatio,
      maxUpperShadowRatio: 0.4,
      cooldownDays: 3,
      useMarketFilter: false,
    },
    options.cost
  );

  const primaryRun = options.useMarketFilter ? withFilterRun : noFilterRun;

  // 4. 若帶入 --scan，直接以記憶體快取跑 3×3 參數高原矩陣
  let scanResults: ScanCellResult[] | null = null;
  if (options.scan) {
    scanResults = [];
    const biasGrid = [6, 8, 10];
    const volGrid = [1.2, 1.5, 2.0];
    for (const maxBias20 of biasGrid) {
      for (const minVolRatio of volGrid) {
        const res = runPortfolioBacktest(
          loadedStocks,
          marketTable,
          twiiRes.bars,
          {
            maxBias20,
            minVolRatio,
            maxUpperShadowRatio: 0.4,
            cooldownDays: 3,
            useMarketFilter: options.useMarketFilter,
          },
          options.cost
        );
        scanResults.push({
          maxBias20,
          minVolRatio,
          totalTrades: res.summary.totalTrades,
          winRatePct: res.summary.winRatePct,
          expectancyPct: res.summary.expectancyPct,
          profitFactor: res.summary.profitFactor,
          portfolioMddPct: res.summary.portfolioMddPct,
        });
      }
    }
  }

  // 5. 輸出終端報表與 JSON 檔案
  printReport(
    options,
    loadedStocks,
    twiiRes.bars,
    primaryRun.summary,
    noFilterRun.summary,
    withFilterRun.summary,
    scanResults
  );

  const reportPayload = {
    version: '5.3.0',
    generatedAt: new Date().toISOString(),
    elapsedSec: round2((Date.now() - startTime) / 1000),
    config: {
      years: options.years,
      sampleRequested: options.symbols ? options.symbols.length : options.sample,
      sampleEffective: loadedStocks.length,
      seed: options.symbols ? null : DEFAULT_SEED,
      maxBias20: options.maxBias20,
      minVolRatio: options.minVolRatio,
      maxUpperShadowRatio: 0.4,
      cooldownDays: 3,
      useMarketFilter: options.useMarketFilter,
      positionWeightForMdd: POSITION_WEIGHT,
      cost: options.cost,
    },
    twiiBenchmark: {
      startDate: twiiRes.bars[0]?.date ?? null,
      endDate: twiiRes.bars[twiiRes.bars.length - 1]?.date ?? null,
      ...computeTwiiStats(twiiRes.bars),
    },
    universe: loadedStocks.map((x) => x.stock),
    summary: primaryRun.summary,
    marketFilterComparison: {
      withMarketFilter: withFilterRun.summary,
      withoutMarketFilter: noFilterRun.summary,
    },
    parameterPlateauScan: scanResults
      ? {
          matrix: scanResults,
          positiveCount: scanResults.filter((r) => r.totalTrades > 0 && r.expectancyPct > 0).length,
          passed:
            scanResults.filter((r) => r.totalTrades > 0 && r.expectancyPct > 0).length >= 7,
        }
      : null,
    trades: primaryRun.trades,
  };

  fs.writeFileSync(REPORT_OUTPUT_PATH, JSON.stringify(reportPayload, null, 2), 'utf8');
}

main().catch((err) => {
  console.error('❌ 回測執行失敗:', err instanceof Error ? err.message : err);
  process.exit(1);
});
