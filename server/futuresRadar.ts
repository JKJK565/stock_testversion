/**
 * 微台指（TMF）關鍵價位與順勢作戰卡雷達模組（v5.7.0）
 * - 資料源：既有 getMarketOverview().wtx、fetchTaiexKeyLevels()，以及 Yahoo Finance ^TWII 60 分 K（10 分鐘快取、6 秒逾時、失敗優雅降級）
 * - 關鍵價位警戒帶：±60 點（為免費版 5 分鐘輪詢預留提前預警緩衝）
 * - 防洗版冷卻鎖：同價位 60 分鐘冷卻且須先離開 >80 點；15 分鐘急動 >=150 點同方向 60 分鐘限推 1 次
 * - 微台指每點 = 10 元，完整輸出開倉區、ATR 硬停損（上限 250 點）、1 口風險金額、1.2R 與波段兩段停利
 */

import type { MarketOverviewResponse, TaiexKeyLevelsResult } from './marketData';

export const FUTURES_KEY_LEVEL_BAND_PTS = 60;
export const FUTURES_ENTRY_HALF_BAND_PTS = 20;
export const FUTURES_COOLDOWN_MS = 60 * 60 * 1000; // 60 分鐘
export const FUTURES_REARM_LEAVE_PTS = 80;
export const FUTURES_SUDDEN_MOVE_PTS = 150;
export const FUTURES_SUDDEN_WINDOW_MS = 15 * 60 * 1000; // 15 分鐘
export const FUTURES_TMF_POINT_VALUE = 10; // 微台指每點 10 元
export const FUTURES_MAX_STOP_PTS = 250;
export const FUTURES_DEFAULT_STOP_PTS = 120;
const FUTURES_60M_CACHE_TTL_MS = 10 * 60 * 1000; // 10 分鐘
const FUTURES_60M_TIMEOUT_MS = 6000; // 6 秒

export type FuturesDailyDirection = 'LONG' | 'SHORT' | 'RANGE';
export type FuturesKeyLevelSide = 'RESISTANCE' | 'SUPPORT';
export type FuturesActionBias =
  | 'SHORT_WATCH'
  | 'LONG_WATCH'
  | 'SHORT_TRIM_WATCH'
  | 'LONG_TRIM_WATCH';

export interface FuturesRadarDeps {
  getMarketOverview: (force?: boolean) => Promise<MarketOverviewResponse>;
  fetchTaiexKeyLevels: (
    currentPrice?: number,
    intradayTradeValueTwd?: number
  ) => Promise<TaiexKeyLevelsResult>;
  fetchWithTimeout: (
    url: string,
    options?: RequestInit,
    timeoutMs?: number
  ) => Promise<globalThis.Response>;
  safeParseJsonResponse: <T = any>(
    res: globalThis.Response,
    endpointLabel?: string
  ) => Promise<T | null>;
  getTaipeiMarketStatus: () => {
    dateString: string;
    hour: number;
    minute: number;
    isWeekday: boolean;
    timeInMinutes?: number;
    [key: string]: any;
  };
}

let radarDeps: FuturesRadarDeps | null = null;

export function registerFuturesRadarDeps(deps: FuturesRadarDeps) {
  radarDeps = deps;
}

function getDeps(): FuturesRadarDeps {
  if (!radarDeps) {
    throw new Error(
      '[futuresRadar] Dependencies not registered. Call registerFuturesRadarDeps() on server startup.'
    );
  }
  return radarDeps;
}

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

export interface FuturesKeyLevelItem {
  key: string;
  name: string;
  category: '60M_MA' | 'DAILY_PIVOT' | 'PREV_DAY_HL';
  price: number;
  diffPts: number; // level.price - currentPrice（正為上方壓力，負為下方支撐）
  absDistancePts: number;
  side: FuturesKeyLevelSide;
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

export interface FuturesKeyLevelWithCard extends FuturesKeyLevelItem {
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

export interface FuturesRadarSnapshot {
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
  allKeyLevels: FuturesKeyLevelItem[];
  nearestResistances: FuturesKeyLevelWithCard[];
  nearestSupports: FuturesKeyLevelWithCard[];
  tradingWindow: FuturesTradingWindowStatus;
  updatedAt: string;
}

export interface FuturesAlertCooldownState {
  priceHistory: Array<{ ts: number; price: number }>;
  levelLocks: Map<string, { triggeredAt: number; levelPrice: number; hasLeftBy80Pts: boolean }>;
  suddenMoveLocks: { UP?: number; DOWN?: number };
}

export function createFuturesAlertCooldownState(): FuturesAlertCooldownState {
  return {
    priceHistory: [],
    levelLocks: new Map(),
    suddenMoveLocks: {},
  };
}

export const futuresAlertCooldownState: FuturesAlertCooldownState =
  createFuturesAlertCooldownState();

export interface FuturesSuddenMoveAlert {
  direction: 'UP' | 'DOWN';
  deltaPts: number;
  fromPrice: number;
  currentPrice: number;
  windowMinutes: number;
  label: string;
  note: string;
}

export interface EvaluateFuturesAlertInput {
  currentPrice: number;
  dailyClose: number;
  dailyMa20: number;
  dailyPrevMa20: number;
  dailyLevels: {
    pivotPoint: number;
    resistance1: number;
    support1: number;
    prevHigh: number;
    prevLow: number;
  };
  indicators60m: {
    ma5: number | null;
    ma20: number | null;
    ma60: number | null;
    atr14: number | null;
    volRatio: number | null;
  };
  nowMs?: number;
  bandPts?: number;
  force?: boolean;
}

export interface EvaluateFuturesAlertResult {
  dailyDirection: FuturesDailyDirection;
  dailyDirectionLabel: string;
  triggered: boolean;
  keyLevelCard: FuturesBattleCard | null;
  suddenMove: FuturesSuddenMoveAlert | null;
  blockedByCooldownKeys: string[];
  allKeyLevels: FuturesKeyLevelItem[];
  nearestResistances: FuturesKeyLevelWithCard[];
  nearestSupports: FuturesKeyLevelWithCard[];
}

// -------------------------------------------------------------------------
// 60 分 K 快取與純技術指標計算
// -------------------------------------------------------------------------
let cache60m: { data: Futures60mIndicators; expireAt: number } | null = null;

export function compute60mIndicatorsFromBars(
  bars: Array<{ high: number; low: number; close: number; volume: number }>
): Futures60mIndicators {
  if (!Array.isArray(bars) || bars.length === 0) {
    return {
      available: false,
      ma5: null,
      ma20: null,
      ma60: null,
      atr14: null,
      volRatio: null,
      barCount: 0,
      fetchedAt: new Date().toISOString(),
    };
  }

  const closes = bars.map((b) => b.close);
  const sma = (arr: number[], period: number): number | null => {
    if (arr.length < period) return null;
    const sum = arr.slice(-period).reduce((acc, v) => acc + v, 0);
    return Number((sum / period).toFixed(1));
  };

  const ma5 = sma(closes, 5);
  const ma20 = sma(closes, 20);
  const ma60 = sma(closes, 60);

  let atr14: number | null = null;
  if (bars.length >= 15) {
    const trs: number[] = [];
    for (let i = 1; i < bars.length; i++) {
      const prevClose = bars[i - 1].close;
      const cur = bars[i];
      const tr = Math.max(
        cur.high - cur.low,
        Math.abs(cur.high - prevClose),
        Math.abs(cur.low - prevClose)
      );
      if (Number.isFinite(tr) && tr >= 0) {
        trs.push(tr);
      }
    }
    if (trs.length >= 14) {
      const recent14 = trs.slice(-14);
      atr14 = Number((recent14.reduce((a, b) => a + b, 0) / recent14.length).toFixed(1));
    }
  }

  let volRatio: number | null = null;
  const nonZeroVols = bars.map((b) => b.volume).filter((v) => Number.isFinite(v) && v > 0);
  if (nonZeroVols.length >= 6) {
    const latestVol = nonZeroVols[nonZeroVols.length - 1];
    const prev5Avg =
      nonZeroVols.slice(-6, -1).reduce((a, b) => a + b, 0) / 5;
    if (prev5Avg > 0) {
      volRatio = Number((latestVol / prev5Avg).toFixed(2));
    }
  }

  return {
    available: ma20 !== null || atr14 !== null,
    ma5,
    ma20,
    ma60,
    atr14,
    volRatio,
    barCount: bars.length,
    fetchedAt: new Date().toISOString(),
  };
}

export async function fetchTaiex60mIndicators(force = false): Promise<Futures60mIndicators> {
  const now = Date.now();
  if (!force && cache60m && now < cache60m.expireAt) {
    return cache60m.data;
  }

  const { fetchWithTimeout, safeParseJsonResponse } = getDeps();
  const url = 'https://query1.finance.yahoo.com/v8/finance/chart/%5ETWII?range=1mo&interval=60m';

  try {
    const res = await fetchWithTimeout(
      url,
      { headers: { 'User-Agent': 'Mozilla/5.0' } },
      FUTURES_60M_TIMEOUT_MS
    );
    if (res.ok) {
      const data = await safeParseJsonResponse(res, 'FuturesRadar-TAIEX-60m');
      const quote = data?.chart?.result?.[0]?.indicators?.quote?.[0];
      if (quote && Array.isArray(quote.close)) {
        const bars: Array<{ high: number; low: number; close: number; volume: number }> = [];
        for (let i = 0; i < quote.close.length; i++) {
          const c = quote.close[i];
          if (typeof c === 'number' && !isNaN(c) && c > 0) {
            const rawH = quote.high?.[i];
            const rawL = quote.low?.[i];
            const rawV = quote.volume?.[i];
            const h =
              typeof rawH === 'number' && !isNaN(rawH) && rawH > 0 ? Math.max(rawH, c) : c;
            const l =
              typeof rawL === 'number' && !isNaN(rawL) && rawL > 0 ? Math.min(rawL, c) : c;
            const v = typeof rawV === 'number' && !isNaN(rawV) && rawV > 0 ? rawV : 0;
            bars.push({ high: h, low: l, close: c, volume: v });
          }
        }
        if (bars.length >= 5) {
          const computed = compute60mIndicatorsFromBars(bars);
          cache60m = {
            data: computed,
            expireAt: now + FUTURES_60M_CACHE_TTL_MS,
          };
          return computed;
        }
      }
    }
  } catch (err: any) {
    console.warn('[FuturesRadar] Yahoo 60m fetch failed (degrading to daily key levels):', err?.message || err);
  }

  if (cache60m) {
    return cache60m.data;
  }

  return {
    available: false,
    ma5: null,
    ma20: null,
    ma60: null,
    atr14: null,
    volRatio: null,
    barCount: 0,
    fetchedAt: null,
  };
}

// -------------------------------------------------------------------------
// 台北時間（UTC+8）交易啟用時段與自動靜音禁區判斷
// -------------------------------------------------------------------------
export function evaluateFuturesTradingWindow(params: {
  isWeekday: boolean;
  hour: number;
  minute: number;
}): FuturesTradingWindowStatus {
  const { isWeekday, hour, minute } = params;
  const mins = hour * 60 + minute;
  const taipeiTimeStr = `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;

  // 靜音禁區 1：00:00 ~ 05:00（半夜靜音省額度）
  if (mins >= 0 && mins <= 5 * 60) {
    return {
      isActive: false,
      isMutedZone: true,
      session: 'MUTED',
      label: '🌙 深夜自動靜音禁區（00:00–05:00）',
      muteReason: 'MUTE_OVERNIGHT_0000_0500',
      taipeiTimeStr,
    };
  }

  // 靜音禁區 2：08:45 ~ 09:05（開盤亂流，含 08:45 不含 09:05）
  if (mins >= 8 * 60 + 45 && mins < 9 * 60 + 5) {
    return {
      isActive: false,
      isMutedZone: true,
      session: 'MUTED',
      label: '🔇 早盤開盤亂流靜音（08:45–09:05）',
      muteReason: 'MUTE_OPEN_TURBULENCE_0845_0905',
      taipeiTimeStr,
    };
  }

  // 靜音禁區 3：22:30 ~ 22:45（美股開盤洗盤）
  if (mins >= 22 * 60 + 30 && mins <= 22 * 60 + 45) {
    return {
      isActive: false,
      isMutedZone: true,
      session: 'MUTED',
      label: '🔇 美股開盤洗盤靜音（22:30–22:45）',
      muteReason: 'MUTE_US_OPEN_2230_2245',
      taipeiTimeStr,
    };
  }

  if (!isWeekday) {
    return {
      isActive: false,
      isMutedZone: false,
      session: 'CLOSED',
      label: '⏸️ 週末休市（僅啟用於週一至五 09:05–13:35 / 15:00–23:30）',
      muteReason: 'WEEKEND_CLOSED',
      taipeiTimeStr,
    };
  }

  // 日盤啟用時段：09:05 ~ 13:35
  if (mins >= 9 * 60 + 5 && mins <= 13 * 60 + 35) {
    return {
      isActive: true,
      isMutedZone: false,
      session: 'DAY',
      label: '🟢 日盤監控啟用中（09:05–13:35）',
      taipeiTimeStr,
    };
  }

  // 夜盤精華啟用時段：15:00 ~ 23:30（22:30~22:45 已於上方靜音攔截）
  if (mins >= 15 * 60 && mins <= 23 * 60 + 30) {
    return {
      isActive: true,
      isMutedZone: false,
      session: 'NIGHT',
      label: '🟢 夜盤精華監控啟用中（15:00–23:30）',
      taipeiTimeStr,
    };
  }

  return {
    isActive: false,
    isMutedZone: false,
    session: 'CLOSED',
    label: '⏸️ 非自動監控時段（啟用：日盤 09:05–13:35 / 夜盤 15:00–23:30）',
    muteReason: 'OUTSIDE_ACTIVE_HOURS',
    taipeiTimeStr,
  };
}

// -------------------------------------------------------------------------
// 日 K 方向定調、關鍵價位整理與微台作戰卡試算
// -------------------------------------------------------------------------
export function determineFuturesDailyDirection(
  dailyClose: number,
  dailyMa20: number,
  dailyPrevMa20: number
): {
  direction: FuturesDailyDirection;
  label: string;
  note: string;
} {
  if (dailyClose <= 0 || dailyMa20 <= 0) {
    return {
      direction: 'RANGE',
      label: '⚪ 盤整雙向',
      note: '日 K 均線資料不足，採區間雙向觀察（上緣偏空、下緣偏多）',
    };
  }

  const distPct = Math.abs((dailyClose - dailyMa20) / dailyMa20) * 100;
  if (distPct <= 1.0) {
    return {
      direction: 'RANGE',
      label: '⚪ 盤整雙向',
      note: `日 K 距 20MA (${Math.round(dailyMa20).toLocaleString()}) 僅 ${distPct.toFixed(2)}%（±1% 內），區間上緣偏空觀察、下緣偏多觀察`,
    };
  }

  if (dailyClose < dailyMa20 && dailyMa20 < dailyPrevMa20) {
    return {
      direction: 'SHORT',
      label: '🔴 日K偏空',
      note: `日 K 收盤低於 20MA (${Math.round(dailyMa20).toLocaleString()}) 且月線下彎：空方為主，撞壓偏空觀察、觸撐僅減碼／破底翻觀察`,
    };
  }

  if (dailyClose > dailyMa20 && dailyMa20 > dailyPrevMa20) {
    return {
      direction: 'LONG',
      label: '🟢 日K偏多',
      note: `日 K 收盤站上 20MA (${Math.round(dailyMa20).toLocaleString()}) 且月線上揚：多方為主，測撐偏多觀察、撞強壓僅減碼／防假突破`,
    };
  }

  return {
    direction: 'RANGE',
    label: '⚪ 盤整雙向',
    note: `日 K 與 20MA (${Math.round(dailyMa20).toLocaleString()}) 方向尚未同步，採區間雙向紀律操作`,
  };
}

export function buildFuturesKeyLevels(params: {
  currentPrice: number;
  dailyLevels: {
    pivotPoint: number;
    resistance1: number;
    support1: number;
    prevHigh: number;
    prevLow: number;
  };
  indicators60m: {
    ma20: number | null;
    ma60: number | null;
  };
}): FuturesKeyLevelItem[] {
  const { currentPrice, dailyLevels, indicators60m } = params;
  const raw: Array<{
    key: string;
    name: string;
    category: FuturesKeyLevelItem['category'];
    price: number | null | undefined;
  }> = [
    { key: '60M_MA20', name: '60分K 20MA', category: '60M_MA', price: indicators60m.ma20 },
    { key: '60M_MA60', name: '60分K 60MA', category: '60M_MA', price: indicators60m.ma60 },
    { key: 'PIVOT', name: '今日 Pivot', category: 'DAILY_PIVOT', price: dailyLevels.pivotPoint },
    { key: 'R1', name: '今日壓力 R1', category: 'DAILY_PIVOT', price: dailyLevels.resistance1 },
    { key: 'S1', name: '今日支撐 S1', category: 'DAILY_PIVOT', price: dailyLevels.support1 },
    { key: 'PREV_HIGH', name: '前日高點', category: 'PREV_DAY_HL', price: dailyLevels.prevHigh },
    { key: 'PREV_LOW', name: '前日低點', category: 'PREV_DAY_HL', price: dailyLevels.prevLow },
  ];

  const items: FuturesKeyLevelItem[] = [];
  for (const r of raw) {
    if (typeof r.price !== 'number' || !Number.isFinite(r.price) || r.price <= 0) continue;
    const rounded = Number(r.price.toFixed(1));
    const diffPts = Number((rounded - currentPrice).toFixed(1));
    items.push({
      key: r.key,
      name: r.name,
      category: r.category,
      price: rounded,
      diffPts,
      absDistancePts: Number(Math.abs(diffPts).toFixed(1)),
      side: rounded >= currentPrice ? 'RESISTANCE' : 'SUPPORT',
    });
  }

  return items.sort((a, b) => a.absDistancePts - b.absDistancePts);
}

export function buildFuturesBattleCard(params: {
  level: FuturesKeyLevelItem;
  allKeyLevels: FuturesKeyLevelItem[];
  dailyDirection: FuturesDailyDirection;
  atr14_60m: number | null;
}): FuturesBattleCard {
  const { level, allKeyLevels, dailyDirection, atr14_60m } = params;
  const isResistance = level.side === 'RESISTANCE';

  // 建議方向與對應說明（嚴守日 K 順勢原則）
  let actionBias: FuturesActionBias;
  let actionLabel: string;
  let actionDetail: string;

  if (dailyDirection === 'SHORT') {
    if (isResistance) {
      actionBias = 'SHORT_WATCH';
      actionLabel = '🔴 偏空觀察';
      actionDetail =
        '日 K 空方為主逼近壓力位：等 15 分 K 收黑或留長上影線確認再進場偏空，勿市價追單。';
    } else {
      actionBias = 'SHORT_TRIM_WATCH';
      actionLabel = '⚠️ 空單減碼／破底翻觀察';
      actionDetail =
        '日 K 空方為主觸及大支撐：既有空單優先分批減碼，不亂推追多；僅在 15 分 K 留長下影收紅時列破底翻觀察。';
    }
  } else if (dailyDirection === 'LONG') {
    if (!isResistance) {
      actionBias = 'LONG_WATCH';
      actionLabel = '🟢 偏多觀察';
      actionDetail =
        '日 K 多方為主回測支撐位：等 15 分 K 收紅或留長下影線止跌確認再進場偏多，勿市價追單。';
    } else {
      actionBias = 'LONG_TRIM_WATCH';
      actionLabel = '⚠️ 多單減碼／假突破警戒';
      actionDetail =
        '日 K 多方為主逼近強壓位：既有多單優先逢高分批減碼鎖利，防範假突破長上影回落，勿於壓力區追多。';
    }
  } else {
    if (isResistance) {
      actionBias = 'SHORT_WATCH';
      actionLabel = '🔴 偏空觀察（區間上緣）';
      actionDetail =
        '日 K 盤整區間逼近上緣壓力：等 15 分 K 收黑或留長上影線確認再輕倉偏空，勿市價追單。';
    } else {
      actionBias = 'LONG_WATCH';
      actionLabel = '🟢 偏多觀察（區間下緣）';
      actionDetail =
        '日 K 盤整區間回測下緣支撐：等 15 分 K 收紅或留長下影線確認再輕倉偏多，勿市價追單。';
    }
  }

  const entryZoneLow = Math.round(level.price - FUTURES_ENTRY_HALF_BAND_PTS);
  const entryZoneHigh = Math.round(level.price + FUTURES_ENTRY_HALF_BAND_PTS);
  const entryZoneText = `${entryZoneLow.toLocaleString()} ~ ${entryZoneHigh.toLocaleString()}`;

  const hasAtr = typeof atr14_60m === 'number' && Number.isFinite(atr14_60m) && atr14_60m > 0;
  const rawStopPts = hasAtr ? Math.round(1.2 * (atr14_60m as number)) : FUTURES_DEFAULT_STOP_PTS;
  const isHighVolatilityWarning = hasAtr && 1.2 * (atr14_60m as number) > FUTURES_MAX_STOP_PTS;
  const stopDistancePts = Math.max(40, Math.min(rawStopPts, FUTURES_MAX_STOP_PTS));
  const riskPerLotTwd = stopDistancePts * FUTURES_TMF_POINT_VALUE;
  const target1Pts = Math.round(stopDistancePts * 1.2);

  // 壓力位以空方視角計算停損(上方)/停利(下方)；支撐位以多方視角計算停損(下方)/停利(上方)
  let stopLossPrice: number;
  let target1Price: number;
  let swingTargetPrice: number;
  let swingTargetName: string;

  if (isResistance) {
    stopLossPrice = Math.round(level.price + stopDistancePts);
    target1Price = Math.round(level.price - target1Pts);
    const lowerLevels = allKeyLevels
      .filter((l) => l.key !== level.key && l.price < level.price - 30)
      .sort((a, b) => b.price - a.price);
    const nextSupport =
      lowerLevels.find((l) => level.price - l.price >= target1Pts) || lowerLevels[0];
    if (nextSupport) {
      swingTargetPrice = Math.round(nextSupport.price);
      swingTargetName = nextSupport.name;
    } else {
      swingTargetPrice = Math.round(level.price - Math.round(stopDistancePts * 2.0));
      swingTargetName = '2R 波段目標';
    }
  } else {
    stopLossPrice = Math.round(level.price - stopDistancePts);
    target1Price = Math.round(level.price + target1Pts);
    const upperLevels = allKeyLevels
      .filter((l) => l.key !== level.key && l.price > level.price + 30)
      .sort((a, b) => a.price - b.price);
    const nextResistance =
      upperLevels.find((l) => l.price - level.price >= target1Pts) || upperLevels[0];
    if (nextResistance) {
      swingTargetPrice = Math.round(nextResistance.price);
      swingTargetName = nextResistance.name;
    } else {
      swingTargetPrice = Math.round(level.price + Math.round(stopDistancePts * 2.0));
      swingTargetName = '2R 波段目標';
    }
  }

  return {
    levelKey: level.key,
    levelName: level.name,
    levelPrice: level.price,
    side: level.side,
    diffPts: level.diffPts,
    absDistancePts: level.absDistancePts,
    dailyDirection,
    actionBias,
    actionLabel,
    actionDetail,
    entryZoneLow,
    entryZoneHigh,
    entryZoneText,
    stopDistancePts,
    stopLossPrice,
    riskPerLotTwd,
    isHighVolatilityWarning,
    volatilityNote: isHighVolatilityWarning
      ? '⚠️ 波動過大，建議僅下 1 口或觀望'
      : undefined,
    target1Price,
    target1Pts,
    swingTargetPrice,
    swingTargetName,
    swingTargetNote: '剩餘部位守 60 分 K 5MA 移動停利',
  };
}

// -------------------------------------------------------------------------
// 純函式：關鍵價位警報＋15 分鐘急動異動＋60 分鐘冷卻／離開 80 點重武裝檢核
// -------------------------------------------------------------------------
export function evaluateFuturesKeyLevelAlert(
  input: EvaluateFuturesAlertInput,
  state: FuturesAlertCooldownState = futuresAlertCooldownState
): EvaluateFuturesAlertResult {
  const nowMs = typeof input.nowMs === 'number' ? input.nowMs : Date.now();
  const bandPts =
    typeof input.bandPts === 'number' && input.bandPts > 0
      ? input.bandPts
      : FUTURES_KEY_LEVEL_BAND_PTS;
  const force = Boolean(input.force);
  const currentPrice = Number(input.currentPrice || 0);

  const dirInfo = determineFuturesDailyDirection(
    input.dailyClose,
    input.dailyMa20,
    input.dailyPrevMa20
  );

  const allKeyLevels = buildFuturesKeyLevels({
    currentPrice,
    dailyLevels: input.dailyLevels,
    indicators60m: {
      ma20: input.indicators60m.ma20,
      ma60: input.indicators60m.ma60,
    },
  });

  const attachCard = (level: FuturesKeyLevelItem): FuturesKeyLevelWithCard => ({
    ...level,
    battleCard: buildFuturesBattleCard({
      level,
      allKeyLevels,
      dailyDirection: dirInfo.direction,
      atr14_60m: input.indicators60m.atr14,
    }),
  });

  const nearestResistances = allKeyLevels
    .filter((l) => l.side === 'RESISTANCE')
    .sort((a, b) => a.price - b.price)
    .slice(0, 2)
    .map(attachCard);

  const nearestSupports = allKeyLevels
    .filter((l) => l.side === 'SUPPORT')
    .sort((a, b) => b.price - a.price)
    .slice(0, 2)
    .map(attachCard);

  if (currentPrice <= 0) {
    return {
      dailyDirection: dirInfo.direction,
      dailyDirectionLabel: dirInfo.label,
      triggered: false,
      keyLevelCard: null,
      suddenMove: null,
      blockedByCooldownKeys: [],
      allKeyLevels,
      nearestResistances,
      nearestSupports,
    };
  }

  // 1. 維護近 15 分鐘價格快照並檢查突發急殺／急拉 >= 150 點（不受價位配額限制）
  const cutoffTs = nowMs - FUTURES_SUDDEN_WINDOW_MS;
  state.priceHistory = state.priceHistory.filter((p) => p.ts >= cutoffTs && p.ts <= nowMs);

  let suddenMove: FuturesSuddenMoveAlert | null = null;
  if (state.priceHistory.length > 0) {
    let maxSnap = state.priceHistory[0];
    let minSnap = state.priceHistory[0];
    for (const snap of state.priceHistory) {
      if (snap.price > maxSnap.price) maxSnap = snap;
      if (snap.price < minSnap.price) minSnap = snap;
    }

    const dropPts = Number((maxSnap.price - currentPrice).toFixed(1));
    const surgePts = Number((currentPrice - minSnap.price).toFixed(1));

    if (dropPts >= FUTURES_SUDDEN_MOVE_PTS && dropPts >= surgePts) {
      const lastDownTs = state.suddenMoveLocks.DOWN;
      const inCooldown = !force && lastDownTs !== undefined && nowMs - lastDownTs < FUTURES_COOLDOWN_MS;
      if (!inCooldown) {
        if (!force) state.suddenMoveLocks.DOWN = nowMs;
        suddenMove = {
          direction: 'DOWN',
          deltaPts: -dropPts,
          fromPrice: maxSnap.price,
          currentPrice,
          windowMinutes: 15,
          label: `🚨【突發急殺異動】15 分鐘內急跌 ${Math.round(dropPts)} 點`,
          note: '短線賣壓急湧，嚴禁盲目摸底接刀；等 15 分 K 縮量止跌或回測壓力再依紀律操作。',
        };
      }
    } else if (surgePts >= FUTURES_SUDDEN_MOVE_PTS) {
      const lastUpTs = state.suddenMoveLocks.UP;
      const inCooldown = !force && lastUpTs !== undefined && nowMs - lastUpTs < FUTURES_COOLDOWN_MS;
      if (!inCooldown) {
        if (!force) state.suddenMoveLocks.UP = nowMs;
        suddenMove = {
          direction: 'UP',
          deltaPts: surgePts,
          fromPrice: minSnap.price,
          currentPrice,
          windowMinutes: 15,
          label: `⚡【突發急拉異動】15 分鐘內急漲 +${Math.round(surgePts)} 點`,
          note: '短線急拉追高風險極大，嚴禁市價追單；待拉回關鍵支撐或 15 分 K 確認結構。',
        };
      }
    }
  }

  state.priceHistory.push({ ts: nowMs, price: currentPrice });

  // 2. 更新既有冷卻鎖的「已離開 > 80 點」重武裝標記
  for (const [, lock] of state.levelLocks.entries()) {
    if (Math.abs(currentPrice - lock.levelPrice) > FUTURES_REARM_LEAVE_PTS) {
      lock.hasLeftBy80Pts = true;
    }
  }

  // 3. 檢查警戒帶內（預設 ±60 點）的關鍵價位
  const inBandLevels = allKeyLevels.filter((l) => l.absDistancePts <= bandPts);
  const blockedByCooldownKeys: string[] = [];
  let keyLevelCard: FuturesBattleCard | null = null;

  for (const level of inBandLevels) {
    const existingLock = state.levelLocks.get(level.key);
    if (!force && existingLock) {
      const within60mCooldown = nowMs - existingLock.triggeredAt < FUTURES_COOLDOWN_MS;
      if (within60mCooldown || !existingLock.hasLeftBy80Pts) {
        blockedByCooldownKeys.push(level.key);
        continue;
      }
    }

    keyLevelCard = buildFuturesBattleCard({
      level,
      allKeyLevels,
      dailyDirection: dirInfo.direction,
      atr14_60m: input.indicators60m.atr14,
    });
    if (!force) {
      state.levelLocks.set(level.key, {
        triggeredAt: nowMs,
        levelPrice: level.price,
        hasLeftBy80Pts: false,
      });
    }
    break;
  }

  // 手動強制測試（force=true）時若無價位在警戒帶內，改以最近 1 條關鍵價位產出完整作戰卡供測試檢視
  if (force && !keyLevelCard && allKeyLevels.length > 0) {
    keyLevelCard = buildFuturesBattleCard({
      level: allKeyLevels[0],
      allKeyLevels,
      dailyDirection: dirInfo.direction,
      atr14_60m: input.indicators60m.atr14,
    });
  }

  return {
    dailyDirection: dirInfo.direction,
    dailyDirectionLabel: dirInfo.label,
    triggered: Boolean(keyLevelCard || suddenMove),
    keyLevelCard,
    suddenMove,
    blockedByCooldownKeys,
    allKeyLevels,
    nearestResistances,
    nearestSupports,
  };
}

// -------------------------------------------------------------------------
// 格式化微台作戰卡 Telegram 純文字訊息（嚴禁使用 Markdown parse_mode 敏感語法）
// -------------------------------------------------------------------------
export function formatFuturesBattleCardForTelegram(params: {
  dateStr: string;
  timeStr: string;
  currentPrice: number;
  dailyDirectionLabel: string;
  dailyMa20: number;
  indicators60m: {
    ma5: number | null;
    atr14: number | null;
    volRatio: number | null;
  };
  card?: FuturesBattleCard | null;
  suddenMove?: FuturesSuddenMoveAlert | null;
  isManualTest?: boolean;
}): string {
  const {
    dateStr,
    timeStr,
    currentPrice,
    dailyDirectionLabel,
    dailyMa20,
    indicators60m,
    card,
    suddenMove,
    isManualTest,
  } = params;

  const volStr =
    indicators60m.volRatio !== null ? `${indicators60m.volRatio.toFixed(2)}x` : 'N/A（日K降級）';
  const atrStr =
    indicators60m.atr14 !== null ? `${indicators60m.atr14.toFixed(1)} 點` : '預設 120 點';
  const ma5Str =
    indicators60m.ma5 !== null ? `${Math.round(indicators60m.ma5).toLocaleString()} 點` : '60分K 5MA';

  const parts: string[] = [];
  const testTag = isManualTest ? ' [手動測試]' : '';

  if (suddenMove) {
    parts.push(
      `${suddenMove.label}${testTag} (${dateStr} ${timeStr})\n` +
        `• 台指期現價：${Math.round(currentPrice).toLocaleString()} 點（15 分鐘前 ${Math.round(suddenMove.fromPrice).toLocaleString()} 點，變動 ${suddenMove.deltaPts > 0 ? '+' : ''}${Math.round(suddenMove.deltaPts)} 點）\n` +
        `• 大盤定調：${dailyDirectionLabel}（日K 20MA ${Math.round(dailyMa20).toLocaleString()}）｜60分K量能比：${volStr}\n` +
        `• 應對紀律：${suddenMove.note}`
    );
  }

  if (card) {
    const distSign = card.diffPts >= 0 ? '上方' : '下方';
    const volWarnLine = card.volatilityNote ? `\n  ${card.volatilityNote}` : '';
    parts.push(
      `⚡【微台指 TMF 關鍵價位作戰卡】${card.actionLabel}${testTag} (${dateStr} ${timeStr})\n\n` +
        `• 現價與關鍵位：台指期 ${Math.round(currentPrice).toLocaleString()} 點｜觸及【${card.levelName} ${Math.round(card.levelPrice).toLocaleString()} 點】（${distSign} ${Math.round(card.absDistancePts)} 點）\n` +
        `• 大盤定調：${dailyDirectionLabel}（日K 20MA ${Math.round(dailyMa20).toLocaleString()} 點）\n` +
        `• 60 分 K 結構：量能比 ${volStr}｜ATR14 ${atrStr}\n` +
        `• 建議方向：${card.actionLabel} — ${card.actionDetail}\n\n` +
        `🎯【微台 1 口作戰試算（每點 10 元）】\n` +
        `• 參考開倉區：${card.entryZoneText} 點（關鍵位 ±20 點）\n` +
        `• 硬停損參考：${card.stopLossPrice.toLocaleString()} 點（距離 ${card.stopDistancePts} 點｜1 口微台預估風險 NT$${card.riskPerLotTwd.toLocaleString()}）${volWarnLine}\n` +
        `• 兩段停利參考：\n` +
        `  1) 第 1 目標（1.2R 落袋）：${card.target1Price.toLocaleString()} 點（+${card.target1Pts} 點）\n` +
        `  2) 波段目標：${card.swingTargetPrice.toLocaleString()} 點（${card.swingTargetName}；${card.swingTargetNote}，參考 ${ma5Str}）\n\n` +
        `🛡️ 風險提醒：請避開重大總經數據公布前後 30 分鐘；單日連續停損 2 筆立即停手，絕不凹單攤平。`
    );
  }

  return parts.join('\n\n────────────────\n\n');
}

// -------------------------------------------------------------------------
// 綜合快照查詢（供 GET /api/futures/radar 與排程監控使用）
// -------------------------------------------------------------------------
export async function getFuturesRadarSnapshot(
  force = false
): Promise<FuturesRadarSnapshot> {
  const { getMarketOverview, fetchTaiexKeyLevels, getTaipeiMarketStatus } = getDeps();
  const marketStatus = getTaipeiMarketStatus();
  const tradingWindow = evaluateFuturesTradingWindow({
    isWeekday: Boolean(marketStatus.isWeekday),
    hour: Number(marketStatus.hour || 0),
    minute: Number(marketStatus.minute || 0),
  });

  const [overview, indicators60m] = await Promise.all([
    getMarketOverview(force),
    fetchTaiex60mIndicators(force),
  ]);

  const wtx = overview.wtx;
  const taiex = overview.taiex;
  const hasWtx = Boolean(wtx && typeof wtx.price === 'number' && wtx.price > 0);
  const currentPrice = hasWtx
    ? Number(wtx!.price.toFixed(1))
    : taiex && taiex.price > 0
    ? Number(taiex.price.toFixed(1))
    : 0;

  const levels = await fetchTaiexKeyLevels(
    currentPrice > 0 ? currentPrice : undefined,
    taiex?.tradeValue
  );

  const resolvedPrice =
    currentPrice > 0 ? currentPrice : Number((levels.latestClose || 0).toFixed(1));
  const change = hasWtx
    ? Number((wtx!.change || 0).toFixed(1))
    : Number((taiex?.change || 0).toFixed(1));
  const changePercent = hasWtx
    ? Number((wtx!.changePercent || 0).toFixed(2))
    : Number((taiex?.changePercent || 0).toFixed(2));
  const updateTime = hasWtx
    ? wtx!.updateTime || tradingWindow.taipeiTimeStr
    : taiex?.updateTime || tradingWindow.taipeiTimeStr;

  const dailyClose = levels.latestClose > 0 ? levels.latestClose : resolvedPrice;
  const dirInfo = determineFuturesDailyDirection(dailyClose, levels.ma20, levels.prevMa20);

  const allKeyLevels = buildFuturesKeyLevels({
    currentPrice: resolvedPrice,
    dailyLevels: {
      pivotPoint: levels.pivotPoint,
      resistance1: levels.resistance1,
      support1: levels.support1,
      prevHigh: levels.prevHigh,
      prevLow: levels.prevLow,
    },
    indicators60m: {
      ma20: indicators60m.ma20,
      ma60: indicators60m.ma60,
    },
  });

  const attachCard = (level: FuturesKeyLevelItem): FuturesKeyLevelWithCard => ({
    ...level,
    battleCard: buildFuturesBattleCard({
      level,
      allKeyLevels,
      dailyDirection: dirInfo.direction,
      atr14_60m: indicators60m.atr14,
    }),
  });

  const nearestResistances = allKeyLevels
    .filter((l) => l.side === 'RESISTANCE')
    .sort((a, b) => a.price - b.price)
    .slice(0, 2)
    .map(attachCard);

  const nearestSupports = allKeyLevels
    .filter((l) => l.side === 'SUPPORT')
    .sort((a, b) => b.price - a.price)
    .slice(0, 2)
    .map(attachCard);

  return {
    symbol: hasWtx ? wtx!.symbol || 'WTX&' : '^TWII',
    name: hasWtx ? '微台指 / 台指期 (TMF/TX)' : '加權指數（期貨備援）',
    priceSource: hasWtx ? 'WTX& 即時報價' : 'TAIEX 即時備援',
    price: resolvedPrice,
    change,
    changePercent,
    updateTime,
    dailyDirection: dirInfo.direction,
    dailyDirectionLabel: dirInfo.label,
    dailyDirectionNote: dirInfo.note,
    dailyLevels: {
      latestClose: dailyClose,
      ma20: levels.ma20,
      prevMa20: levels.prevMa20,
      pivotPoint: levels.pivotPoint,
      resistance1: levels.resistance1,
      support1: levels.support1,
      prevHigh: levels.prevHigh,
      prevLow: levels.prevLow,
    },
    indicators60m,
    triggerBandPts: FUTURES_KEY_LEVEL_BAND_PTS,
    allKeyLevels,
    nearestResistances,
    nearestSupports,
    tradingWindow,
    updatedAt: new Date().toISOString(),
  };
}
