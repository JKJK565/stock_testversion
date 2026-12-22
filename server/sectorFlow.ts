import fs from 'fs';
import path from 'path';

// =========================================================================
// 族群資金流向與成交金額異常放大雷達 (v5.6.4)
// 使用證交所免費開放資料 STOCK_DAY_ALL（零 FinMind 額度消耗），
// 依成交金額（億元）、占比變化 (pp)、扣除大盤量能之超額吸金強度 (%) 與法人淨買超金額排序。
// =========================================================================

export interface SectorFlowDeps {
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
}

let sectorFlowDeps: SectorFlowDeps | null = null;

export function registerSectorFlowDeps(deps: SectorFlowDeps): void {
  sectorFlowDeps = deps;
}

function getDeps(): SectorFlowDeps {
  if (!sectorFlowDeps) {
    throw new Error('[sectorFlow] Dependencies not registered. Call registerSectorFlowDeps() on server startup.');
  }
  return sectorFlowDeps;
}

export interface StockDayAllRow {
  Date?: string;
  Code?: string;
  Name?: string;
  TradeVolume?: string | number;
  TradeValue?: string | number;
  OpeningPrice?: string | number;
  HighestPrice?: string | number;
  LowestPrice?: string | number;
  ClosingPrice?: string | number;
  Change?: string | number;
  Transaction?: string | number;
}

export interface SectorDayInstItem {
  trustNetLots: number;
  foreignNetLots: number | null;
  [key: string]: any;
}

export interface DailySectorFlowSnapshot {
  date: string; // YYYY-MM-DD
  totalMarketValueBillion: number;
  sectors: Record<string, number>;
}

export interface SectorTopStock {
  code: string;
  name: string;
  changePct: number;
  tradeValueBillion: number;
}

export interface SectorFlowItem {
  sector: string;
  stockCount: number;
  tradeValueBillion: number;
  sharePct: number;
  advancingCount: number; // 當日漲幅 >= +5% 強勢家數
  decliningCount: number; // 當日跌幅 <= -4% 轉弱家數
  avgChangePct: number;
  instNetBillion: number; // (trustNetLots + (foreignNetLots ?? 0)) * 1000 * closePrice / 1e8
  turnoverChangePct: number | null; // 較近 5 日族群均額增幅 (%)
  shareShiftPp: number | null; // 今日占比減近 5 日平均占比 (pp)
  excessFlowPct: number | null; // turnoverChangePct - marketTurnoverChangePct (%)
  inflowScore: number;
  outflowScore: number;
  topStocks: SectorTopStock[];
}

export interface SectorCapitalFlowResult {
  asOfDate: string;
  totalMarketValueBillion: number;
  marketTurnoverChangePct: number | null;
  baselineDaysCount: number;
  allSectors: SectorFlowItem[];
  inflowSectors: SectorFlowItem[];
  outflowSectors: SectorFlowItem[];
  closePriceMap: Map<string, number>;
}

export interface ComputeSectorFlowParams {
  rows: StockDayAllRow[];
  asOfDate?: string;
  instMap?: Map<string, SectorDayInstItem> | null;
  historySnapshots?: DailySectorFlowSnapshot[];
  deps?: Pick<SectorFlowDeps, 'getStockName' | 'isBlacklistedStock' | 'getStockIndustryTheme'>;
}

export const SECTOR_FLOW_HISTORY_FILE = path.join(process.cwd(), '.daily_sector_flow_history.json');
const MAX_HISTORY_TRADING_DAYS = 12;

function round2(n: number): number {
  return Number(n.toFixed(2));
}

function parseTwseNumeric(raw: string | number | undefined | null): number {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) ? raw : NaN;
  }
  const cleaned = String(raw ?? '')
    .replace(/,/g, '')
    .replace(/^\+/, '')
    .trim();
  if (!cleaned || cleaned === '--' || cleaned === '---' || cleaned.toUpperCase().startsWith('X')) {
    return NaN;
  }
  const val = Number(cleaned);
  return Number.isFinite(val) ? val : NaN;
}

function parseTwseRocDateToIso(raw: string | undefined | null): string | null {
  const s = String(raw ?? '').trim();
  if (!s) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  const digits = s.replace(/\D/g, '');
  if (digits.length === 7) {
    const rocYear = parseInt(digits.slice(0, 3), 10);
    const month = digits.slice(3, 5);
    const day = digits.slice(5, 7);
    if (rocYear > 90 && rocYear < 200) {
      return `${rocYear + 1911}-${month}-${day}`;
    }
  } else if (digits.length === 8) {
    return `${digits.slice(0, 4)}-${digits.slice(4, 6)}-${digits.slice(6, 8)}`;
  }
  return null;
}

export function loadSectorFlowHistory(filePath: string = SECTOR_FLOW_HISTORY_FILE): DailySectorFlowSnapshot[] {
  try {
    if (!fs.existsSync(filePath)) return [];
    const raw = fs.readFileSync(filePath, 'utf-8');
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(
        (item: any) =>
          item &&
          typeof item.date === 'string' &&
          /^\d{4}-\d{2}-\d{2}$/.test(item.date) &&
          typeof item.totalMarketValueBillion === 'number' &&
          Number.isFinite(item.totalMarketValueBillion) &&
          item.sectors &&
          typeof item.sectors === 'object'
      )
      .sort((a: DailySectorFlowSnapshot, b: DailySectorFlowSnapshot) => a.date.localeCompare(b.date));
  } catch (err: any) {
    console.warn('[sectorFlow] Failed to load history snapshots:', err?.message || err);
    return [];
  }
}

export function saveSectorFlowSnapshot(
  snapshot: DailySectorFlowSnapshot,
  filePath: string = SECTOR_FLOW_HISTORY_FILE
): DailySectorFlowSnapshot[] {
  if (!snapshot.date || !/^\d{4}-\d{2}-\d{2}$/.test(snapshot.date) || snapshot.totalMarketValueBillion <= 0) {
    return loadSectorFlowHistory(filePath);
  }
  const existing = loadSectorFlowHistory(filePath);
  const byDate = new Map<string, DailySectorFlowSnapshot>();
  for (const item of existing) {
    byDate.set(item.date, item);
  }
  byDate.set(snapshot.date, {
    date: snapshot.date,
    totalMarketValueBillion: round2(snapshot.totalMarketValueBillion),
    sectors: Object.fromEntries(
      Object.entries(snapshot.sectors).map(([k, v]) => [k, round2(v)])
    ),
  });
  const trimmed = Array.from(byDate.values())
    .sort((a, b) => a.date.localeCompare(b.date))
    .slice(-MAX_HISTORY_TRADING_DAYS);

  try {
    fs.writeFileSync(filePath, JSON.stringify(trimmed, null, 2), 'utf-8');
  } catch (err: any) {
    console.warn('[sectorFlow] Failed to write history snapshots:', err?.message || err);
  }
  return trimmed;
}

/**
 * 純函式計算全市場各族群資金流向、成交金額異常放大與法人淨買超金額（便於單元驗證與回測）
 */
export function computeSectorCapitalFlow(params: ComputeSectorFlowParams): SectorCapitalFlowResult {
  const resolvedDeps = params.deps ?? getDeps();
  const { getStockName, isBlacklistedStock, getStockIndustryTheme } = resolvedDeps;
  const rows = Array.isArray(params.rows) ? params.rows : [];
  const instMap = params.instMap ?? null;
  const historySnapshots = Array.isArray(params.historySnapshots) ? params.historySnapshots : [];

  const closePriceMap = new Map<string, number>();

  interface InternalStockEntry {
    code: string;
    name: string;
    changePct: number;
    tradeValueBillion: number;
    instNetBillion: number;
  }

  const sectorBuckets = new Map<string, InternalStockEntry[]>();
  let detectedDate = '';
  let totalMarketValueBillionRaw = 0;

  for (const row of rows) {
    if (!detectedDate && row?.Date) {
      const parsed = parseTwseRocDateToIso(row.Date);
      if (parsed) detectedDate = parsed;
    }

    const code = String(row?.Code ?? '').trim();
    // 僅統計 4 碼普通股（排除 00xx ETF、特別股、權證）
    if (!/^[1-9]\d{3}$/.test(code)) continue;

    const closePrice = parseTwseNumeric(row?.ClosingPrice);
    if (!Number.isFinite(closePrice) || closePrice <= 0) continue;

    closePriceMap.set(code, closePrice);

    const rawName = String(row?.Name ?? '').trim();
    const name = getStockName(code, rawName) || rawName || code;
    if (isBlacklistedStock(code, name)) continue;

    let tradeValueTwd = parseTwseNumeric(row?.TradeValue);
    if (!Number.isFinite(tradeValueTwd) || tradeValueTwd <= 0) {
      const volShares = parseTwseNumeric(row?.TradeVolume);
      if (Number.isFinite(volShares) && volShares > 0) {
        tradeValueTwd = volShares * closePrice;
      } else {
        tradeValueTwd = 0;
      }
    }
    const tradeValueBillion = tradeValueTwd / 1e8;

    const rawChange = parseTwseNumeric(row?.Change);
    const change = Number.isFinite(rawChange) ? rawChange : 0;
    const prevClose = closePrice - change;
    const changePct = prevClose > 0 ? (change / prevClose) * 100 : 0;

    const inst = instMap?.get(code);
    const totalInstLots = inst
      ? Number(inst.trustNetLots || 0) + Number(inst.foreignNetLots ?? 0)
      : 0;
    const instNetBillion = (totalInstLots * 1000 * closePrice) / 1e8;

    totalMarketValueBillionRaw += tradeValueBillion;

    const { industryTheme } = getStockIndustryTheme(code, name);
    const sector = (industryTheme || '').trim() || '其他主流電子';

    const list = sectorBuckets.get(sector);
    const entry: InternalStockEntry = {
      code,
      name,
      changePct,
      tradeValueBillion,
      instNetBillion,
    };
    if (list) {
      list.push(entry);
    } else {
      sectorBuckets.set(sector, [entry]);
    }
  }

  const asOfDate =
    params.asOfDate && /^\d{4}-\d{2}-\d{2}$/.test(params.asOfDate)
      ? params.asOfDate
      : detectedDate || new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Taipei' }).format(new Date());

  const totalMarketValueBillion = round2(totalMarketValueBillionRaw);

  // 取「早於 asOfDate 的最近 5 個交易日」計算基準
  const priorSnapshots = historySnapshots
    .filter((s) => s.date < asOfDate && s.totalMarketValueBillion > 0)
    .sort((a, b) => a.date.localeCompare(b.date))
    .slice(-5);

  const baselineDaysCount = priorSnapshots.length;
  let marketTurnoverChangePct: number | null = null;
  if (baselineDaysCount > 0 && totalMarketValueBillionRaw > 0) {
    const avgMarketVal =
      priorSnapshots.reduce((sum, s) => sum + s.totalMarketValueBillion, 0) / baselineDaysCount;
    if (avgMarketVal > 0) {
      marketTurnoverChangePct = round2(((totalMarketValueBillionRaw - avgMarketVal) / avgMarketVal) * 100);
    }
  }

  const allSectors: SectorFlowItem[] = [];

  for (const [sector, stocks] of sectorBuckets.entries()) {
    const sectorTradeValRaw = stocks.reduce((sum, s) => sum + s.tradeValueBillion, 0);
    // 僅統計至少 2 檔且總成交額 >= 1 億元之族群
    if (stocks.length < 2 || sectorTradeValRaw < 1.0) continue;

    const tradeValueBillion = round2(sectorTradeValRaw);
    const sharePct =
      totalMarketValueBillionRaw > 0
        ? round2((sectorTradeValRaw / totalMarketValueBillionRaw) * 100)
        : 0;
    const advancingCount = stocks.filter((s) => s.changePct >= 5.0).length;
    const decliningCount = stocks.filter((s) => s.changePct <= -4.0).length;
    const avgChangePct = round2(stocks.reduce((sum, s) => sum + s.changePct, 0) / stocks.length);
    const instNetBillion = round2(stocks.reduce((sum, s) => sum + s.instNetBillion, 0));

    let turnoverChangePct: number | null = null;
    let shareShiftPp: number | null = null;
    let excessFlowPct: number | null = null;

    if (baselineDaysCount > 0) {
      const validHistory = priorSnapshots.filter(
        (snap) => typeof snap.sectors[sector] === 'number' && snap.sectors[sector] > 0 && snap.totalMarketValueBillion > 0
      );
      if (validHistory.length > 0) {
        const avgSectorVal =
          validHistory.reduce((sum, snap) => sum + snap.sectors[sector], 0) / validHistory.length;
        const avgSectorShare =
          validHistory.reduce(
            (sum, snap) => sum + (snap.sectors[sector] / snap.totalMarketValueBillion) * 100,
            0
          ) / validHistory.length;

        if (avgSectorVal > 0) {
          turnoverChangePct = round2(((sectorTradeValRaw - avgSectorVal) / avgSectorVal) * 100);
        }
        shareShiftPp = round2(sharePct - avgSectorShare);
        if (turnoverChangePct !== null && marketTurnoverChangePct !== null) {
          excessFlowPct = round2(turnoverChangePct - marketTurnoverChangePct);
        }
      }
    }

    // 代表股 Top 3：優先取強勢且成交額大的代表標的
    const topStocks: SectorTopStock[] = [...stocks]
      .sort((a, b) => {
        const aBoost = a.changePct >= 5.0 ? 1.6 : a.changePct > 0 ? 1.15 : 0.75;
        const bBoost = b.changePct >= 5.0 ? 1.6 : b.changePct > 0 ? 1.15 : 0.75;
        const aWeight = a.tradeValueBillion * aBoost * (1 + Math.max(-0.4, Math.min(1.0, a.changePct / 10)));
        const bWeight = b.tradeValueBillion * bBoost * (1 + Math.max(-0.4, Math.min(1.0, b.changePct / 10)));
        if (bWeight !== aWeight) return bWeight - aWeight;
        return b.tradeValueBillion - a.tradeValueBillion;
      })
      .slice(0, 3)
      .map((s) => ({
        code: s.code,
        name: s.name,
        changePct: round2(s.changePct),
        tradeValueBillion: round2(s.tradeValueBillion),
      }));

    // 綜合吸金評分 & 撤出評分
    const liquidityWeight = Math.min(18, Math.log1p(sectorTradeValRaw) * 3.5);
    const excessComponent =
      excessFlowPct !== null ? Math.max(-40, Math.min(120, excessFlowPct)) * 0.45 : 0;
    const shareShiftComponent =
      shareShiftPp !== null ? Math.max(-5, Math.min(8, shareShiftPp)) * 7.5 : 0;

    const inflowScore = round2(
      (baselineDaysCount > 0
        ? excessComponent + shareShiftComponent
        : sharePct * 1.4) +
        avgChangePct * 6.5 +
        advancingCount * 6.0 -
        decliningCount * 4.5 +
        Math.max(-25, Math.min(35, instNetBillion * 2.2)) +
        liquidityWeight
    );

    const outflowScore = round2(
      (baselineDaysCount > 0
        ? Math.max(0, -(shareShiftPp ?? 0)) * 7.5 +
          (excessFlowPct !== null && excessFlowPct < 0 ? Math.min(80, Math.abs(excessFlowPct)) * 0.3 : 0) +
          (avgChangePct <= -1.0 && turnoverChangePct !== null && turnoverChangePct > 15
            ? Math.min(40, turnoverChangePct * 0.35)
            : 0)
        : 0) +
        Math.max(0, -avgChangePct) * 7.0 +
        decliningCount * 6.5 +
        Math.max(0, -instNetBillion) * 2.4 -
        advancingCount * 3.5
    );

    allSectors.push({
      sector,
      stockCount: stocks.length,
      tradeValueBillion,
      sharePct,
      advancingCount,
      decliningCount,
      avgChangePct,
      instNetBillion,
      turnoverChangePct,
      shareShiftPp,
      excessFlowPct,
      inflowScore,
      outflowScore,
      topStocks,
    });
  }

  // 前 3 名異常吸金族群
  const inflowSectors = [...allSectors]
    .filter(
      (s) =>
        s.inflowScore > 0 &&
        (s.avgChangePct > 0 ||
          s.advancingCount > 0 ||
          (s.excessFlowPct !== null && s.excessFlowPct > 10) ||
          s.instNetBillion > 0)
    )
    .sort((a, b) => b.inflowScore - a.inflowScore)
    .slice(0, 3);

  const inflowNames = new Set(inflowSectors.map((s) => s.sector));

  // 前 2 名明顯撤出族群（排除已入選吸金榜之族群）
  const outflowSectors = [...allSectors]
    .filter(
      (s) =>
        !inflowNames.has(s.sector) &&
        (s.avgChangePct < 0 ||
          s.decliningCount > 0 ||
          s.instNetBillion < -0.5 ||
          (s.shareShiftPp !== null && s.shareShiftPp < -0.25))
    )
    .sort((a, b) => b.outflowScore - a.outflowScore)
    .slice(0, 2);

  return {
    asOfDate,
    totalMarketValueBillion,
    marketTurnoverChangePct,
    baselineDaysCount,
    allSectors,
    inflowSectors,
    outflowSectors,
    closePriceMap,
  };
}

/**
 * 抓取證交所免費開放資料 STOCK_DAY_ALL，計算族群資金流向並寫入近 12 日精簡歷史檔
 */
export async function fetchSectorCapitalFlow(
  asOfDate?: string,
  instMap?: Map<string, SectorDayInstItem> | null,
  historyFilePath: string = SECTOR_FLOW_HISTORY_FILE
): Promise<SectorCapitalFlowResult> {
  const { fetchWithTimeout, safeParseJsonResponse } = getDeps();
  const emptyResult: SectorCapitalFlowResult = {
    asOfDate: asOfDate || '',
    totalMarketValueBillion: 0,
    marketTurnoverChangePct: null,
    baselineDaysCount: 0,
    allSectors: [],
    inflowSectors: [],
    outflowSectors: [],
    closePriceMap: new Map<string, number>(),
  };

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
      console.warn(`[sectorFlow] TWSE STOCK_DAY_ALL HTTP ${res.status}`);
      return emptyResult;
    }

    const rows = await safeParseJsonResponse<StockDayAllRow[]>(res, 'TWSE-OpenAPI-STOCK_DAY_ALL-SectorFlow');
    if (!Array.isArray(rows) || rows.length === 0) {
      return emptyResult;
    }

    const historySnapshots = loadSectorFlowHistory(historyFilePath);
    const computed = computeSectorCapitalFlow({
      rows,
      asOfDate,
      instMap,
      historySnapshots,
    });

    // 將當日精簡快照寫入 .daily_sector_flow_history.json（僅保留近 12 個交易日）
    if (computed.totalMarketValueBillion > 0 && computed.allSectors.length > 0) {
      const sectorsMap: Record<string, number> = {};
      for (const s of computed.allSectors) {
        sectorsMap[s.sector] = s.tradeValueBillion;
      }
      saveSectorFlowSnapshot(
        {
          date: computed.asOfDate,
          totalMarketValueBillion: computed.totalMarketValueBillion,
          sectors: sectorsMap,
        },
        historyFilePath
      );
    }

    return computed;
  } catch (err: any) {
    console.warn('[sectorFlow] Failed to fetch/compute sector capital flow:', err?.message || err);
    return emptyResult;
  }
}

/**
 * 格式化族群資金流向摘要文字（供 AI 早報 Prompt 與靜態備援模板共用）
 */
export function formatSectorFlowText(flow: SectorCapitalFlowResult | null | undefined): string {
  if (!flow || flow.allSectors.length === 0) {
    return '（證交所盤後族群成交金額資料暫未取得，請以權值與三大法人籌碼為主）';
  }

  const fmtSign = (v: number, digits = 1): string => `${v >= 0 ? '+' : ''}${v.toFixed(digits)}`;

  const baselineHeader =
    flow.baselineDaysCount === 0
      ? `追蹤總成交額 ${flow.totalMarketValueBillion.toFixed(1)} 億（首日建檔中，尚無歷史均額基準）`
      : `追蹤總成交額 ${flow.totalMarketValueBillion.toFixed(1)} 億（對照近 ${flow.baselineDaysCount} 日均額 ${
          flow.marketTurnoverChangePct !== null ? `${fmtSign(flow.marketTurnoverChangePct, 1)}%` : '—'
        }）`;

  const formatItemLine = (s: SectorFlowItem, idx: number, isOutflow: boolean): string => {
    const flowMetrics =
      flow.baselineDaysCount === 0 || s.turnoverChangePct === null
        ? '首日建檔中，尚無歷史均額基準'
        : `較近5日均額 ${fmtSign(s.turnoverChangePct, 1)}%｜占比變化 ${
            s.shareShiftPp !== null ? `${fmtSign(s.shareShiftPp, 2)}pp` : '—'
          }｜超額吸金 ${s.excessFlowPct !== null ? `${fmtSign(s.excessFlowPct, 1)}%` : '—'}`;
    const countTag = isOutflow
      ? `轉弱(≤-4%) ${s.decliningCount} 檔`
      : `強勢(≥+5%) ${s.advancingCount} 檔`;
    const leaders =
      s.topStocks.length > 0
        ? s.topStocks
            .map((st) => `${st.name}(${st.code}) ${fmtSign(st.changePct, 1)}% / ${st.tradeValueBillion.toFixed(1)}億`)
            .join('、')
        : '—';

    return `  ${idx + 1}. 【${s.sector}】成交 ${s.tradeValueBillion.toFixed(1)} 億（占比 ${s.sharePct.toFixed(1)}%｜${flowMetrics}）｜均漲跌 ${fmtSign(s.avgChangePct, 2)}%｜${countTag}｜法人淨額 ${fmtSign(s.instNetBillion, 2)} 億｜代表股：${leaders}`;
  };

  const lines: string[] = [`資料日 ${flow.asOfDate}｜${baselineHeader}`];

  if (flow.inflowSectors.length > 0) {
    lines.push('🔥 異常吸金 Top 3 族群：');
    flow.inflowSectors.forEach((s, i) => lines.push(formatItemLine(s, i, false)));
  } else {
    lines.push('🔥 異常吸金 Top 3 族群：（當日無明顯資金集中吸金族群）');
  }

  if (flow.outflowSectors.length > 0) {
    lines.push('❄️ 明顯撤出 Top 2 族群：');
    flow.outflowSectors.forEach((s, i) => lines.push(formatItemLine(s, i, true)));
  }

  return lines.join('\n');
}
