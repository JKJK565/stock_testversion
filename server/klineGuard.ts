// =========================================================================
// 日 K 還原價與異常跳空防呆模組 (v5.2.0)
// 單一來源清洗、除權息／減資／面額變更跳空向後連續還原
// =========================================================================

export type KlineSource = 'finmind' | 'yahoo' | 'other';

export interface RawKlineBar {
  date: string;
  open?: number;
  high?: number;
  low?: number;
  close: number;
  volume?: number;
}

export interface SanitizedKlineBar {
  date: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export interface SanitizedKlineResult {
  bars: SanitizedKlineBar[];
  dates: string[];
  opens: number[];
  highs: number[];
  lows: number[];
  closes: number[];
  volumes: number[];
  lastDataDate: string;
  source: KlineSource;
  adjustedGapCount: number;
  hasCorporateActionAdjusted: boolean;
}

function roundPrice4(v: number): number {
  return Number(v.toFixed(4));
}

/**
 * 單一來源日 K 清洗與異常跳空還原：
 * 1. 基礎清洗：依日期由舊到新排序、去除重複日期、過濾 close <= 0 或 NaN 無效列與異常負值
 * 2. 禁止混源拼接：僅接收單一來源序列
 * 3. 若 source === 'finmind'（原始未還原價）：偵測相鄰交易日收盤漲跌幅絕對值 > 11.5%
 *    （突破台股 ±10% 漲跌幅物理限制，代表除權息／減資／面額變更），
 *    以 factor = (curr.open > 0 ? curr.open : curr.close) / prev.close 向後連續還原先前所有 OHLC（成交量不變）
 * 4. 若 source === 'yahoo'：Yahoo 預設已還原，僅做基礎清洗與負值防呆，不重複還原
 */
export function sanitizeAndAdjustKlines(
  rawBars: RawKlineBar[],
  source: KlineSource
): SanitizedKlineResult {
  if (!Array.isArray(rawBars) || rawBars.length === 0) {
    return {
      bars: [],
      dates: [],
      opens: [],
      highs: [],
      lows: [],
      closes: [],
      volumes: [],
      lastDataDate: '',
      source,
      adjustedGapCount: 0,
      hasCorporateActionAdjusted: false,
    };
  }

  // 1. 基礎清洗 + 日期去重（同日保留最後一筆）
  const dedupedByDate = new Map<string, SanitizedKlineBar>();
  for (const row of rawBars) {
    const date = String(row?.date ?? '').trim();
    const close = Number(row?.close);
    if (!date || !Number.isFinite(close) || close <= 0) {
      continue;
    }

    const rawOpen = Number(row?.open);
    const open = Number.isFinite(rawOpen) && rawOpen > 0 ? rawOpen : close;

    const rawHigh = Number(row?.high);
    const baseHigh = Number.isFinite(rawHigh) && rawHigh > 0 ? rawHigh : Math.max(open, close);
    const high = Math.max(baseHigh, open, close);

    const rawLow = Number(row?.low);
    const baseLow = Number.isFinite(rawLow) && rawLow > 0 ? rawLow : Math.min(open, close);
    const low = Math.min(baseLow, open, close);

    const rawVol = Number(row?.volume);
    const volume = Number.isFinite(rawVol) && rawVol >= 0 ? Math.round(rawVol) : 0;

    dedupedByDate.set(date, {
      date,
      open,
      high,
      low: low > 0 ? low : Math.min(open, close),
      close,
      volume,
    });
  }

  // 依日期由舊到新排序
  const bars = Array.from(dedupedByDate.values()).sort((a, b) => a.date.localeCompare(b.date));

  let adjustedGapCount = 0;
  let hasCorporateActionAdjusted = false;

  // 2. 異常跳空（除權息／減資／面額變更）向後連續還原：僅針對 FinMind 原始未還原價
  if (source === 'finmind' && bars.length >= 2) {
    for (let i = 1; i < bars.length; i++) {
      const prev = bars[i - 1];
      const curr = bars[i];
      if (prev.close <= 0) continue;

      const pctJump = Math.abs((curr.close - prev.close) / prev.close);
      if (pctJump > 0.115) {
        const anchor = curr.open > 0 ? curr.open : curr.close;
        const factor = anchor / prev.close;
        if (Number.isFinite(factor) && factor > 0) {
          for (let j = 0; j < i; j++) {
            bars[j].open = roundPrice4(bars[j].open * factor);
            bars[j].high = roundPrice4(bars[j].high * factor);
            bars[j].low = roundPrice4(bars[j].low * factor);
            bars[j].close = roundPrice4(bars[j].close * factor);
          }
          adjustedGapCount++;
          hasCorporateActionAdjusted = true;
        }
      }
    }
  }

  const dates = bars.map((b) => b.date);
  const opens = bars.map((b) => b.open);
  const highs = bars.map((b) => b.high);
  const lows = bars.map((b) => b.low);
  const closes = bars.map((b) => b.close);
  const volumes = bars.map((b) => b.volume);
  const lastDataDate = dates.length > 0 ? dates[dates.length - 1] : '';

  return {
    bars,
    dates,
    opens,
    highs,
    lows,
    closes,
    volumes,
    lastDataDate,
    source,
    adjustedGapCount,
    hasCorporateActionAdjusted,
  };
}
