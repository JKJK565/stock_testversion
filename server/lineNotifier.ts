import 'dotenv/config';
import { getUserData, type WatchlistStockDiagnostic } from './storage';
import type { EveningBriefingContext } from './briefing';
import { evaluateMomentumSignal } from './momentumEngine';
import {
  getFuturesRadarSnapshot,
  evaluateFuturesKeyLevelAlert,
  evaluateFuturesTradingWindow,
  futuresAlertCooldownState,
  formatFuturesBattleCardForTelegram,
  type FuturesAlertCooldownState,
  type FuturesBattleCard,
  type FuturesDailyDirection,
  type FuturesSuddenMoveAlert,
  type FuturesTradingWindowStatus,
} from './futuresRadar';

// -------------------------------------------------------------------------
// 依賴注入介面 (避免與 server.ts 產生循環引用)
// -------------------------------------------------------------------------
export interface LineNotifierDeps {
  getTaipeiDateString: (d?: Date) => string;
  getTaipeiMarketStatus: () => {
    isIntradayTrading: boolean;
    elapsed: number;
    [key: string]: any;
  };
  getStockName: (code: string, fallback?: string) => string;
  passesLiquidityFilter: (price: number, volumeAvg5d: number) => boolean;
  fetchBatchTWSEMisQuotes: (symbols: string[]) => Promise<Map<string, any>>;
  fetchRealtimeTWSEIndices: () => Promise<{
    taiex: any;
    tpex: any;
    isPreOpen?: boolean;
  }>;
  fetchTaiexKeyLevels: (
    currentPrice?: number,
    intradayTradeValueTwd?: number
  ) => Promise<{
    pivotPoint: number;
    resistance1: number;
    resistance2: number;
    support1: number;
    ma20: number;
    [key: string]: any;
  }>;
  getScreenerData: (force?: boolean) => Promise<any>;
  getTurnaroundData: (force?: boolean) => Promise<any>;
  getCachedAvg5dVolume: (symbol: string) => number | undefined;
  getCachedStockMa20?: (symbol: string) => number | undefined;
  fetchWithTimeout: (
    url: string,
    options?: RequestInit,
    timeoutMs?: number
  ) => Promise<globalThis.Response>;
  safeParseJsonResponse: (res: globalThis.Response, contextLabel: string) => Promise<any>;
  estimateIntradayVolume: (curVolumeLots: number, elapsedMinutes: number) => number;
  fetchDispositionStockMap: () => Promise<Map<string, { symbol: string; period: string; reason: string }>>;
}

let notifierDeps: LineNotifierDeps | null = null;

export function registerLineNotifierDeps(deps: LineNotifierDeps) {
  notifierDeps = deps;
}

function getDeps(): LineNotifierDeps {
  if (!notifierDeps) {
    throw new Error('[lineNotifier] Dependencies not registered. Call registerLineNotifierDeps() on server startup.');
  }
  return notifierDeps;
}

// -------------------------------------------------------------------------
// Telegram / LINE 主動推播通知模組 (原生 fetch，無須額外套件)
// -------------------------------------------------------------------------
export const lineAlertedToday = new Set<string>();
let lineAlertLastDate = '';
export const lineScreenerAlertedToday = new Set<string>();
let lineScreenerAlertLastDate = '';
export const MAX_DAILY_LINE_SCREENER_PUSHES = 4;
export let lineScreenerPushCountToday = 0;

export interface DefenseWatchPoolEntry {
  symbol: string;
  name: string;
  price: number;
  openPrice?: number;
  prevClose?: number;
  dayHigh?: number;
  dayLow?: number;
  changePercent: number;
  ma5: number;
  ma10: number;
  ma20: number;
  bias20ma?: number;
  volRatio: number;
  volumeAvg5d: number;
  trustNet10d: number;
  foreignNet5d: number;
  revenueYoY: number | null;
  score: number;
  alphaToday: number;
  suggestedEntryPrice?: number;
  stopLossPrice: number;
  trailingStopPrice?: number;
  firstSeenTime: string;
}

export const defenseWatchPoolToday = new Map<string, DefenseWatchPoolEntry>();
export const lineWatchRadarAlertedToday = new Set<string>();
let lineWatchRadarAlertLastDate = '';
export const lineTaiexLevelAlertedToday = new Set<string>();
let lineTaiexLevelAlertLastDate = '';
export let taiexBreakoutStreak: { date: string; r1Count: number; r2Count: number } = {
  date: '',
  r1Count: 0,
  r2Count: 0,
};
export let dailyLockedTaiexLevels: {
  date: string;
  pivotPoint: number;
  resistance1: number;
  resistance2: number;
  support1: number;
  ma5: number;
  ma20: number;
} | null = null;
let taiexAvg5dTurnoverCache: { date: string; avg5dBillion: number } | null = null;

export type NotificationChannel = 'telegram' | 'line' | 'none';

export function isTelegramEnabled(): boolean {
  const tgToken = (process.env.TELEGRAM_BOT_TOKEN || '').trim();
  const tgChatId = (process.env.TELEGRAM_CHAT_ID || '').trim();
  return Boolean(tgToken && tgChatId);
}

export function getActiveNotificationChannel(): NotificationChannel {
  if (isTelegramEnabled()) {
    return 'telegram';
  }
  const lineToken = (process.env.LINE_CHANNEL_ACCESS_TOKEN || '').trim();
  const lineUserId = (process.env.LINE_USER_ID || '').trim();
  if (lineToken && lineUserId) {
    return 'line';
  }
  return 'none';
}

/**
 * v4.9.0：統一格式化大盤現報點位、漲跌點數與漲跌幅
 * 範例：現報 38,626.7 點 (-350.2 點 / -0.90%)
 */
function formatTaiexNowText(params: {
  price?: number | null;
  change?: number | null;
  changePercent?: number | null;
  prevClose?: number | null;
}): string {
  const price = Number(params.price || 0);
  if (price <= 0) return '現報 —';

  const prevClose = Number(params.prevClose || 0);
  let change: number | null =
    typeof params.change === 'number' && !isNaN(params.change)
      ? params.change
      : prevClose > 0
      ? price - prevClose
      : null;

  let changePct: number | null =
    typeof params.changePercent === 'number' && !isNaN(params.changePercent)
      ? params.changePercent
      : prevClose > 0 && change !== null
      ? (change / prevClose) * 100
      : null;

  if (change === null && changePct !== null && changePct !== -100) {
    const estPrev = price / (1 + changePct / 100);
    change = price - estPrev;
  }

  const priceStr = price.toLocaleString('en-US', {
    minimumFractionDigits: 1,
    maximumFractionDigits: 1,
  });

  if (change !== null && changePct !== null) {
    const chgSign = change > 0 ? '+' : '';
    const pctSign = changePct > 0 ? '+' : '';
    return `現報 ${priceStr} 點 (${chgSign}${change.toFixed(1)} 點 / ${pctSign}${changePct.toFixed(2)}%)`;
  }
  if (changePct !== null) {
    const pctSign = changePct > 0 ? '+' : '';
    return `現報 ${priceStr} 點 (${pctSign}${changePct.toFixed(2)}%)`;
  }
  return `現報 ${priceStr} 點`;
}

function splitTelegramChunks(text: string, maxChunkLen = 3900): string[] {
  const chunks: string[] = [];
  let remaining = text.trim();
  const maxChunks = 6;

  while (remaining.length > maxChunkLen && chunks.length < maxChunks - 1) {
    // 優先在 3,900 字以內的最後一個換行符號切分，避免截斷句子或單行數據
    let splitIdx = remaining.lastIndexOf('\n', maxChunkLen);
    if (splitIdx < Math.floor(maxChunkLen * 0.4)) {
      splitIdx = maxChunkLen;
    }
    const piece = remaining.slice(0, splitIdx).trim();
    if (piece) chunks.push(piece);
    remaining = remaining.slice(splitIdx).trim();
  }

  if (remaining.length > maxChunkLen) {
    const suffix = '\n\n...(內容過長已截斷)';
    remaining = remaining.slice(0, maxChunkLen - suffix.length) + suffix;
  }
  if (remaining) {
    chunks.push(remaining);
  }
  return chunks;
}

/**
 * 共用主動推播函式（保留 sendLinePushMessage 名稱相容既有呼叫端，另匯出 sendNotificationMessage 別名）
 * 1) 優先使用 Telegram Bot API（完全免費無則數上限；嚴禁帶 parse_mode 避免特殊符號導致 400 can't parse entities 靜默丟包）
 * 2) 若未設定 Telegram 變數，自動退回 LINE Messaging API
 * 3) 若兩者皆未設定，靜默回傳 false 不報錯
 */
export async function sendLinePushMessage(text: string): Promise<boolean> {
  const rawText = String(text || '').trim();
  if (!rawText) {
    return false;
  }

  // 1. 優先使用 Telegram Bot API（純文字發送，嚴禁傳遞 parse_mode）
  const tgToken = (process.env.TELEGRAM_BOT_TOKEN || '').trim();
  const tgChatId = (process.env.TELEGRAM_CHAT_ID || '').trim();
  if (tgToken && tgChatId) {
    const chunks = splitTelegramChunks(rawText, 3900);
    try {
      for (let i = 0; i < chunks.length; i++) {
        const chunk = chunks[i];
        const res = await fetch(`https://api.telegram.org/bot${tgToken}/sendMessage`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            chat_id: tgChatId,
            text: chunk,
            disable_web_page_preview: true,
          }),
        });

        if (!res.ok) {
          const errBody = await res.text().catch(() => '');
          console.error(
            `[Telegram Push Error] HTTP ${res.status} (chunk ${i + 1}/${chunks.length}, len=${chunk.length}): ${errBody}`
          );
          return false;
        }
      }
      return true;
    } catch (err: any) {
      console.error('[Telegram Push Error] Network/Request exception:', err?.message || err);
      return false;
    }
  }

  // 2. 退回 LINE Messaging API
  const token = (process.env.LINE_CHANNEL_ACCESS_TOKEN || '').trim();
  const userId = (process.env.LINE_USER_ID || '').trim();
  if (!token || !userId) {
    return false;
  }

  let safeText = rawText;
  if (safeText.length > 4800) {
    const suffix = '\n\n...(內容過長已截斷)';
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

export const sendNotificationMessage = sendLinePushMessage;

/**
 * v5.6.6：放寬早報 6 大實戰模組每節字數預算至 420~520 字（總計嚴控於 3,200 字以內，遠低於 Telegram 4,096 字上限），
 * 確保第 3 節中線防線、第 4 節融資維持率與 v5.6.4 族群資金流向、以及第 6 節未來一週事件完整呈現不被截斷！
 */
export function formatMorningBriefingForLine(dateStr: string, markdown: string): string {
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

  // 各模組獨立預算總上限 = 420 + 450 + 460 + 520 + 500 + 500 = 2,850 字（加標題頁尾約 3,050 字，嚴控 <= 3,200 字）
  const sectionSpecs: Array<{ num: number; label: string; maxLen: number }> = [
    { num: 1, label: '1️⃣【盤勢一句話定調與漲跌原因】', maxLen: 420 },
    { num: 2, label: '2️⃣【量價結構與反彈性質判別】', maxLen: 450 },
    { num: 3, label: '3️⃣【大盤關鍵點位 (Pivot/R1/R2/S1)】', maxLen: 460 },
    { num: 4, label: '4️⃣【籌碼・融資維持率・資金流向與匯率】', maxLen: 520 },
    { num: 5, label: '5️⃣【產業與重點個股重大新聞】', maxLen: 500 },
    { num: 6, label: '6️⃣【盤中作戰 SOP & 未來一週事件】', maxLen: 500 },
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

  if (blocks.length > 0) {
    const header = `📅 ${dateStr} 台股早盤 6 大實戰精華`;
    const assembled = `${header}\n\n${blocks.join('\n\n')}`;
    return assembled.length <= 3200 ? assembled : `${assembled.slice(0, 3198).trimEnd()}…`;
  }

  const fallbackSummary = markdown.replace(/\*\*/g, '').replace(/^#+\s*/gm, '').trim().slice(0, 3100);
  return `📅 ${dateStr} 台股早盤 6 大實戰精華\n\n${fallbackSummary}`;
}

/**
 * v4.7.0：將晚間 20:30 台股盤後覆盤與明日預備晚報濃縮為 3 大模組純文字精華（<= 1,500 字，不帶 parse_mode）
 * 1️⃣ 今日台股盤後籌碼總結
 * 2️⃣ 明日預備關注名單（Top 3）
 * 3️⃣ 庫存持股三色燈號診斷（支援空手 0 檔正常推播）
 */
export function formatEveningBriefingForLine(ctx: EveningBriefingContext): string {
  const { dateStr, marketSummary: m, tomorrowWatchTop3, portfolioSymbols, diagnostics } = ctx;

  const fmtSigned = (v: number, digits = 1): string => {
    const fixed = Number(v.toFixed(digits));
    return `${fixed > 0 ? '+' : ''}${fixed}`;
  };

  // 1️⃣ 今日台股盤後籌碼總結
  const taiexLine =
    m.taiexPrice > 0
      ? `• 加權收盤：${m.taiexPrice.toLocaleString()} 點 (${fmtSigned(m.taiexChange, 1)} / ${fmtSigned(m.taiexChangePercent, 2)}%)｜量能比：${
          m.volumeRatio5d !== null ? `${m.volumeRatio5d}x (對照5日均量)` : '待更新'
        }`
      : `• 加權收盤：暫未取得｜量能比：${m.volumeRatio5d !== null ? `${m.volumeRatio5d}x` : '待更新'}`;

  const instLine = `• 三大法人現貨：合計 ${fmtSigned(m.totalNetTwdBillion, 1)} 億（外資 ${fmtSigned(
    m.foreignNetTwdBillion,
    1
  )} / 投信 ${fmtSigned(m.trustNetTwdBillion, 1)} / 自營 ${fmtSigned(m.dealerNetTwdBillion, 1)}）`;

  const futuresLine =
    m.foreignFuturesNetOI !== null
      ? `• 外資台指期未平倉：${m.foreignFuturesNetOI >= 0 ? '+' : ''}${m.foreignFuturesNetOI.toLocaleString()} 口（單日 ${
          (m.foreignFuturesDailyChange ?? 0) >= 0 ? '+' : ''
        }${(m.foreignFuturesDailyChange ?? 0).toLocaleString()} 口）`
      : '• 外資台指期未平倉：暫未取得';

  const marginBalStr =
    m.marginTotalBillion > 0
      ? `${m.marginTotalBillion.toLocaleString()} 億`
      : m.marginTotalLots > 0
      ? `${m.marginTotalLots.toLocaleString()} 張`
      : '暫未取得';
  const maintStr =
    m.marginMaintenanceRatio !== null ? `｜維持率 ${m.marginMaintenanceRatio}%` : '';
  const marginLine = `• 全市場融資：${marginBalStr}（單日 ${fmtSigned(m.marginChangeBillion, 2)} 億）${maintStr}`;

  const section1 = `1️⃣【今日台股盤後籌碼總結】\n${taiexLine}\n${instLine}\n${futuresLine}\n${marginLine}`;

  // 2️⃣ 明日預備關注名單（Top 3）
  const watchHeaderNote = m.isMarketNotStabilized
    ? '⚠️ 大盤未止跌，以下僅列觀察不追價\n'
    : m.isBearMarketBrake
    ? '⚠️ 大盤偏空防守，僅列觀察嚴控倉位\n'
    : '';

  const watchLines =
    tomorrowWatchTop3.length > 0
      ? tomorrowWatchTop3.slice(0, 3).map((item, idx) => {
          const details: string[] = [];
          if (item.price && item.price > 0) details.push(`現價 $${item.price}`);
          if (item.targetEntryPrice && item.targetEntryPrice > 0) {
            details.push(`買點參考 $${item.targetEntryPrice}`);
          }
          let safeStop = item.stopLossPrice && item.stopLossPrice > 0 ? item.stopLossPrice : 0;
          if (item.targetEntryPrice && item.targetEntryPrice > 0 && (safeStop <= 0 || safeStop >= item.targetEntryPrice)) {
            const refMin = item.price && item.price > 0 ? Math.min(item.targetEntryPrice, item.price) : item.targetEntryPrice;
            safeStop = Number((refMin * 0.95).toFixed(1));
          }
          if (safeStop > 0) {
            details.push(`防守 $${safeStop}`);
          }
          if (typeof item.score === 'number' && item.score > 0) {
            details.push(`評分 ${item.score}`);
          }
          const detailStr = details.length > 0 ? `｜${details.join(' / ')}` : '';
          return `${idx + 1}. ${item.name}(${item.symbol})｜${item.tag}${detailStr}`;
        })
      : ['• 暫無符合嚴選條件之觀察標的，持續保留現金觀望'];

  const section2 = `2️⃣【明日預備關注名單（Top 3）】\n${watchHeaderNote}${watchLines.join('\n')}`;

  // 3️⃣ 庫存持股三色燈號診斷
  const officialDispositions = ctx.officialDispositions || {};
  let section3 = '';
  if (portfolioSymbols.length === 0) {
    section3 = '3️⃣【庫存持股三色燈號診斷】\n• 目前空手（0 檔），保留現金等待止跌訊號';
  } else {
    const greenCount = portfolioSymbols.filter((s) => diagnostics[s]?.dispositionLight === 'GREEN_HOLD').length;
    const yellowCount = portfolioSymbols.filter((s) => diagnostics[s]?.dispositionLight === 'YELLOW_TRIM').length;
    const redCount = portfolioSymbols.filter((s) => diagnostics[s]?.dispositionLight === 'RED_EXIT').length;
    const maxReasonLen = portfolioSymbols.length > 5 ? 42 : 68;
    const stockLines = portfolioSymbols.map((sym) => {
      const d = diagnostics[sym];
      const disp = officialDispositions[sym];
      const dispBadge = disp ? `｜🚨處置股(${disp.period})` : '';
      if (!d) return `• ${sym}${dispBadge}｜查無診斷數據`;
      const pnlNum = d.unrealizedPnlPct ?? 0;
      const pnlStr = `${pnlNum >= 0 ? '+' : ''}${pnlNum}%`;
      const light = d.dispositionLabel || '🟢 續抱發酵';
      const reason = (d.dispositionReason || d.diagnosticNote || '').replace(/\s+/g, ' ').slice(0, maxReasonLen);
      return `• ${d.name}(${sym})${dispBadge}｜損益 ${pnlStr}｜${light}\n  原因：${reason}`;
    });
    section3 =
      `3️⃣【庫存持股三色燈號診斷】(${portfolioSymbols.length}檔｜🟢${greenCount} / 🟡${yellowCount} / 🔴${redCount})\n` +
      stockLines.join('\n');
  }

  const header = `🌙 ${dateStr} 20:30 台股盤後覆盤與明日預備晚報`;
  const fullText = `${header}\n\n${section1}\n\n${section2}\n\n${section3}`;

  if (fullText.length <= 1500) {
    return fullText;
  }

  // 安全控制總字數於 1,500 字內
  return `${fullText.slice(0, 1495).trimEnd()}…`;
}

/**
 * 將晚間自選持股診斷濃縮為「名稱 + 損益% + 燈號結論 + 一句原因」推播（保留相容）
 */
export function formatWatchlistBriefingForLine(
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

  const header = `🌙 ${dateStr} 20:30 持股續抱診斷 (${symbols.length}檔)\n統計：🟢${greenCount} 續抱 / 🟡${yellowCount} 觀察 / 🔴${redCount} 出場`;
  return `${header}\n\n${lines.join('\n\n')}`;
}

/**
 * 盤中持股停損 / 停利自動巡檢與防重複推播機制
 */
export async function checkPortfolioAlertsAndNotify(): Promise<number> {
  const {
    getTaipeiDateString,
    getTaipeiMarketStatus,
    fetchBatchTWSEMisQuotes,
    getStockName,
    estimateIntradayVolume,
  } = getDeps();
  const todayTaipeiDate = getTaipeiDateString();
  const marketStatus = getTaipeiMarketStatus();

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
    type: 'STOP_LOSS' | 'TAKE_PROFIT' | 'TRAILING_BREAKEVEN' | 'CLIMAX_SELL';
    currentPrice: number;
    entryPrice: number;
    stopLossPrice: number;
    triggerPrice: number;
    pnlPct: number;
    ma5?: number;
    highPrice?: number;
    volRatio?: number;
    dropFromHighPct?: number;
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

    // 2. v5.6.0 觸及停利防呆：僅當目標價高於成本價且現價高於成本價（未實現損益 > 0%）時，才允許觸發停利通知，避免目標價誤設低於成本時在虧損狀態誤報停利
    if (
      entryPrice > 0 &&
      targetPrice > entryPrice &&
      currentPrice > entryPrice &&
      currentPrice >= targetPrice
    ) {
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
    // 4. v4.0.0 盤中「爆量出貨警戒 (CLIMAX_SELL)」：
    // 盤中最高漲幅曾達 >= +4%、預估量比 >= 2.5x，且現價已自盤中高點回落 > 3.0%（單日每檔去重）
    const dayHigh = Number(q?.high || 0);
    const prevClose = Number(q?.prevClose || 0);
    const curVolumeLots = Number(q?.volumeLots || 0);
    if (dayHigh > 0 && prevClose > 0 && curVolumeLots > 0) {
      const highGainPct = ((dayHigh - prevClose) / prevClose) * 100;
      const dropFromHighPct = ((dayHigh - currentPrice) / dayHigh) * 100;
      if (highGainPct >= 4.0 && dropFromHighPct > 3.0) {
        const key = `${todayTaipeiDate}:${symbol}:CLIMAX_SELL`;
        if (!lineAlertedToday.has(key) && !seenKeysThisRun.has(key)) {
          const avg5dLots = await resolveAvg5dVolumeLots(symbol);
          if (avg5dLots > 0) {
            const estVolLots =
              marketStatus.isIntradayTrading && marketStatus.elapsed > 0
                ? estimateIntradayVolume(curVolumeLots, marketStatus.elapsed)
                : curVolumeLots;
            const volRatio = Number((estVolLots / avg5dLots).toFixed(2));
            if (volRatio >= 2.5) {
              seenKeysThisRun.add(key);
              pendingAlerts.push({
                key,
                symbol,
                name,
                type: 'CLIMAX_SELL',
                currentPrice,
                entryPrice,
                stopLossPrice,
                triggerPrice: dayHigh,
                pnlPct,
                highPrice: Number(dayHigh.toFixed(2)),
                volRatio,
                dropFromHighPct: Number(dropFromHighPct.toFixed(1)),
              });
            }
          }
        }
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
    if (a.type === 'CLIMAX_SELL') {
      return `⚠️【爆量出貨警戒】${a.symbol} ${a.name} 盤中急拉至 $${a.highPrice} 後爆量 (${a.volRatio}x) 回落至 $${a.currentPrice}（自高點回吐 -${a.dropFromHighPct}%），疑似主力出貨，建議獲利部位分批減碼鎖利！`;
    }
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
  const onlyClimaxSell = pendingAlerts.every((a) => a.type === 'CLIMAX_SELL');
  const headerTitle = onlyBreakeven
    ? `🛡️【移動停利保本提醒】(${todayTaipeiDate} ${taipeiTimeStr})`
    : onlyClimaxSell
    ? `⚠️【爆量出貨警戒】(${todayTaipeiDate} ${taipeiTimeStr})`
    : `🚨【盤中持股風控快訊】(${todayTaipeiDate} ${taipeiTimeStr})`;
  const message = `${headerTitle}\n\n${lines.join('\n\n')}`;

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
 * v5.6.6：盤中選股發動主動推播＋大盤 20MA 防護鎖＋13:00 尾盤確認試單機制
 * - 讀取即時大盤狀態（加權現價 vs 20MA、當日跌幅、當日是否觸發 Pivot 失守／測壓失敗警報），並排除處置股
 * - (a) 【多頭順風模式】（加權 >= 20MA 且無失守／測壓失敗警報）：維持既有盤中強勢買點推播
 * - (b) 【空頭／高震盪防護模式】（加權 < 20MA 或當日已觸發 Pivot 失守／測壓失敗）：
 *       • 09:15 ~ 12:55：禁止直接買進推播，存入當日觀察名單並發送「⚠️【大盤月線下・盤中觀察名單】」
 *       • 13:00 ~ 13:20：重掃當日觀察名單與強勢池，僅通過 4 關（大盤跌幅 > -2.0%、ACTIONABLE_BUY、
 *         自高點回落 < 2.0% 且位處當日振幅 >= 0.65、非處置股且無爆量出貨警戒）才發送「✅【尾盤確認・逆勢抗跌輕倉試單】」
 */
export async function checkIntradayScreenerAndNotify(options?: {
  force?: boolean;
  /** 選用覆寫台北時間分鐘數（例：11*60+20 = 680 表示 11:20），供離線測試驗證時段行為 */
  nowMinutes?: number;
  /** 選用覆寫推播發送函式（供單元／模擬測試攔截而不實際發送 Telegram/LINE） */
  pushSender?: (text: string) => Promise<boolean>;
}): Promise<{
  pushed: boolean;
  holdCashMode: boolean;
  marketNotStabilized: boolean;
  isBearMarketBrake: boolean;
  count: number;
  symbols: string[];
  skippedReason?: string;
  pushMode?: 'BULL_DIRECT' | 'DEFENSE_WATCH' | 'DEFENSE_CLOSING_PROBE' | 'HOLD_CASH';
  preview: string;
}> {
  const {
    getTaipeiDateString,
    getTaipeiMarketStatus,
    getScreenerData,
    getTurnaroundData,
    passesLiquidityFilter,
    getStockName,
    fetchRealtimeTWSEIndices,
    fetchTaiexKeyLevels,
    fetchBatchTWSEMisQuotes,
    fetchDispositionStockMap,
  } = getDeps();

  const force = Boolean(options?.force);
  const pushMessage = options?.pushSender || sendLinePushMessage;
  const todayTaipeiDate = getTaipeiDateString();

  // 跨日自動清空去重 Set、當日防護觀察池與每日推播計數器
  if (lineScreenerAlertLastDate && lineScreenerAlertLastDate !== todayTaipeiDate) {
    lineScreenerAlertedToday.clear();
    defenseWatchPoolToday.clear();
    lineScreenerPushCountToday = 0;
  }
  lineScreenerAlertLastDate = todayTaipeiDate;
  for (const existingKey of Array.from(lineScreenerAlertedToday)) {
    if (!existingKey.startsWith(`${todayTaipeiDate}:`)) {
      lineScreenerAlertedToday.delete(existingKey);
    }
  }

  // v3.8.2 每日選股快訊上限保護（僅在 LINE 免費方案下限制最多 4 則/日；啟用 Telegram Bot 時完全解除上限，僅保留同日同檔去重）
  const telegramActive = isTelegramEnabled();
  if (!force && !telegramActive && !options?.pushSender && lineScreenerPushCountToday >= MAX_DAILY_LINE_SCREENER_PUSHES) {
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

  let nowMinutes: number;
  let taipeiTimeStr: string;
  if (typeof options?.nowMinutes === 'number' && Number.isFinite(options.nowMinutes)) {
    nowMinutes = Math.max(0, Math.min(23 * 60 + 59, Math.floor(options.nowMinutes)));
    taipeiTimeStr = `${String(Math.floor(nowMinutes / 60)).padStart(2, '0')}:${String(nowMinutes % 60).padStart(2, '0')}`;
  } else {
    const marketStatus = getTaipeiMarketStatus();
    if (
      typeof marketStatus?.hour === 'number' &&
      typeof marketStatus?.minute === 'number' &&
      Number.isFinite(marketStatus.hour) &&
      Number.isFinite(marketStatus.minute)
    ) {
      nowMinutes = marketStatus.hour * 60 + marketStatus.minute;
      taipeiTimeStr = `${String(marketStatus.hour).padStart(2, '0')}:${String(marketStatus.minute).padStart(2, '0')}`;
    } else {
      taipeiTimeStr = new Date().toLocaleTimeString('zh-TW', {
        timeZone: 'Asia/Taipei',
        hour12: false,
        hour: '2-digit',
        minute: '2-digit',
      });
      const [hStr, mStr] = taipeiTimeStr.split(':');
      nowMinutes = (parseInt(hStr || '0', 10) || 0) * 60 + (parseInt(mStr || '0', 10) || 0);
    }
  }

  const [screenerData, turnaroundData, rtIndices, dispositionMap] = await Promise.all([
    getScreenerData(true),
    getTurnaroundData(true),
    fetchRealtimeTWSEIndices().catch(() => null),
    fetchDispositionStockMap().catch(
      () => new Map<string, { symbol: string; period: string; reason: string }>()
    ),
  ]);

  const regime = screenerData.marketRegime || turnaroundData.marketRegime;
  const isBearMarketBrake = Boolean(screenerData.isBearMarketBrake || regime?.isBearMarketBrake);
  const isMarketNotStabilized = Boolean(regime?.isMarketNotStabilized);

  // 即時大盤狀態：加權現價 vs 20MA、當日跌幅、當日是否觸發失守 Pivot / 測壓失敗警報
  const liveTaiex = rtIndices?.taiex;
  const taiexPrice =
    liveTaiex?.price && liveTaiex.price > 0
      ? Number(liveTaiex.price)
      : Number(regime?.taiexPrice || 0);

  let taiexMa20 =
    dailyLockedTaiexLevels &&
    dailyLockedTaiexLevels.date === todayTaipeiDate &&
    dailyLockedTaiexLevels.ma20 > 0
      ? dailyLockedTaiexLevels.ma20
      : Number(regime?.taiexMa20 || 0);

  if (taiexMa20 <= 0 && taiexPrice > 0) {
    const liveLevels = await fetchTaiexKeyLevels(taiexPrice, liveTaiex?.tradeValue).catch(() => null);
    if (liveLevels && liveLevels.ma20 > 0) {
      taiexMa20 = liveLevels.ma20;
    }
  }

  const taiexChangePct =
    typeof liveTaiex?.changePercent === 'number' && !isNaN(liveTaiex.changePercent)
      ? Number(liveTaiex.changePercent)
      : typeof regime?.taiexChangePct === 'number' && !isNaN(regime.taiexChangePct)
      ? Number(regime.taiexChangePct)
      : 0;

  const hasBearLevelAlertToday =
    lineTaiexLevelAlertedToday.has(`${todayTaipeiDate}:BREAK_PIVOT`) ||
    lineTaiexLevelAlertedToday.has(`${todayTaipeiDate}:BREAK_S1`) ||
    lineTaiexLevelAlertedToday.has(`${todayTaipeiDate}:REJECT_RESISTANCE`);

  const isBelowMa20 = taiexMa20 > 0 && taiexPrice > 0 && taiexPrice < taiexMa20;
  const isDefenseMode = isBelowMa20 || hasBearLevelAlertToday;
  const isClosingConfirmWindow = nowMinutes >= 13 * 60 && nowMinutes <= 13 * 60 + 20;

  const taiexNowText = formatTaiexNowText({
    price: taiexPrice,
    change: liveTaiex?.change,
    changePercent: taiexChangePct,
    prevClose: liveTaiex?.prevClose,
  });

  // =========================================================================
  // 模式 (b)：【空頭／高震盪防護模式】（加權 < 20MA，或當日已觸發 Pivot 失守／測壓失敗）
  // =========================================================================
  if (isDefenseMode) {
    // (b-2) 13:00 ~ 13:20 尾盤確認窗：4 關嚴審通過才發送輕倉試單推播
    if (isClosingConfirmWindow) {
      // 第 1 關：大盤無系統性崩盤（加權當日跌幅 > -2.0%）
      if (taiexChangePct <= -2.0) {
        console.log(
          `[LINE Screener] 🛑 Closing confirm skipped: TAIEX crash (${taiexChangePct.toFixed(2)}% <= -2.0%), staying in cash.`
        );
        return {
          pushed: false,
          holdCashMode: true,
          marketNotStabilized: isMarketNotStabilized,
          isBearMarketBrake,
          count: 0,
          symbols: [],
          skippedReason: 'MARKET_CRASH_SKIP_CLOSING_PROBE',
          pushMode: 'HOLD_CASH',
          preview: '',
        };
      }

      // 彙整「當日觀察名單 + 強勢動能池」並先排除處置股與空頭破壞股
      const closingPoolMap = new Map<string, DefenseWatchPoolEntry>();
      for (const [sym, entry] of defenseWatchPoolToday.entries()) {
        if (!dispositionMap.has(sym)) {
          closingPoolMap.set(sym, { ...entry });
        }
      }
      for (const s of screenerData.allStocks || []) {
        const symbol = String(s.symbol || '').trim();
        if (!symbol) continue;
        if (dispositionMap.has(symbol)) continue;
        if (s.entryTactic === 'BEARISH_BROKEN') continue;
        if (!passesLiquidityFilter(s.price, s.volumeAvg5d ?? 0)) continue;

        const volRatio = s.estVolumeRatio ?? s.volumeRatio ?? 0;
        const trustNet10d = s.trustNet10d ?? s.trustNetLots ?? 0;
        const foreignNet5d = s.foreignNet5d ?? s.foreignNetLots ?? 0;
        const entryCenter = s.suggestedEntryPrice && s.suggestedEntryPrice > 0 ? s.suggestedEntryPrice : s.price;
        const rawStop = Number(
          (s.stopLossPrice && s.stopLossPrice > 0
            ? s.stopLossPrice
            : s.trailingStopPrice || entryCenter * 0.95
          ).toFixed(1)
        );
        const stopLoss = rawStop < entryCenter ? rawStop : Number((entryCenter * 0.95).toFixed(1));
        const prevEntry = closingPoolMap.get(symbol);

        closingPoolMap.set(symbol, {
          symbol,
          name: (s.name || '').trim() || prevEntry?.name || getStockName(symbol),
          price: s.price,
          openPrice: s.openPrice ?? prevEntry?.openPrice,
          prevClose: s.prevClose ?? prevEntry?.prevClose,
          dayHigh: s.dayHigh ?? prevEntry?.dayHigh ?? s.price,
          dayLow: s.dayLow ?? s.todayLow ?? prevEntry?.dayLow,
          changePercent: s.changePercent,
          ma5: s.ma5 ?? prevEntry?.ma5 ?? 0,
          ma10: s.ma10 ?? prevEntry?.ma10 ?? 0,
          ma20: s.ma20 ?? prevEntry?.ma20 ?? 0,
          bias20ma: s.bias20ma ?? prevEntry?.bias20ma,
          volRatio,
          volumeAvg5d: s.volumeAvg5d ?? prevEntry?.volumeAvg5d ?? 0,
          trustNet10d,
          foreignNet5d,
          revenueYoY: typeof s.revenueYoY === 'number' ? s.revenueYoY : prevEntry?.revenueYoY ?? null,
          score: s.buyRatingScore ?? prevEntry?.score ?? 0,
          alphaToday: s.alphaToday ?? prevEntry?.alphaToday ?? 0,
          suggestedEntryPrice: entryCenter,
          stopLossPrice: stopLoss,
          trailingStopPrice: s.trailingStopPrice ?? prevEntry?.trailingStopPrice,
          firstSeenTime: prevEntry?.firstSeenTime || taipeiTimeStr,
        });
      }

      const poolSymbols = Array.from(closingPoolMap.keys());
      const liveQuotes =
        poolSymbols.length > 0
          ? await fetchBatchTWSEMisQuotes(poolSymbols).catch(() => new Map<string, any>())
          : new Map<string, any>();

      interface ClosingConfirmedCandidate {
        symbol: string;
        name: string;
        price: number;
        changePercent: number;
        volRatio: number;
        score: number;
        alphaToday: number;
        dropFromHighPct: number;
        intradayRangePosPct: number;
        entryRangeText: string;
        stopLossPrice: number;
      }

      const confirmedList: ClosingConfirmedCandidate[] = [];
      for (const entry of closingPoolMap.values()) {
        // 第 4 關（處置股排除）
        if (dispositionMap.has(entry.symbol)) continue;

        const q = liveQuotes.get(entry.symbol);
        const curPrice = q?.price && q.price > 0 ? Number(q.price) : entry.price;
        if (curPrice <= 0) continue;
        if (!passesLiquidityFilter(curPrice, entry.volumeAvg5d)) continue;

        const prevClose = q?.prevClose && q.prevClose > 0 ? Number(q.prevClose) : entry.prevClose ?? curPrice;
        const openPrice = q?.open && q.open > 0 ? Number(q.open) : entry.openPrice ?? prevClose;
        const todayHigh =
          q?.high && q.high > 0
            ? Math.max(Number(q.high), curPrice)
            : Math.max(entry.dayHigh ?? curPrice, curPrice);
        const todayLow =
          q?.low && q.low > 0
            ? Math.min(Number(q.low), curPrice)
            : entry.dayLow !== undefined && entry.dayLow > 0
            ? Math.min(entry.dayLow, curPrice)
            : Math.min(openPrice, curPrice);

        const changePercent =
          q?.price && q.price > 0 && prevClose > 0
            ? Number((((curPrice - prevClose) / prevClose) * 100).toFixed(2))
            : entry.changePercent;
        const liveBias20ma =
          entry.ma20 > 0
            ? Number((((curPrice - entry.ma20) / entry.ma20) * 100).toFixed(2))
            : entry.bias20ma;

        // 第 2 關：仍維持 evaluateMomentumSignal 為 ACTIONABLE_BUY
        const momentumEval = evaluateMomentumSignal({
          price: curPrice,
          openPrice,
          prevClose,
          dayHigh: todayHigh,
          changePercent,
          ma5: entry.ma5,
          ma20: entry.ma20,
          bias20ma: liveBias20ma,
          volRatio: entry.volRatio,
          trustNet10d: entry.trustNet10d,
          foreignNet5d: entry.foreignNet5d,
          revenueYoY: entry.revenueYoY,
        });
        if (momentumEval.status !== 'ACTIONABLE_BUY') continue;
        // 第 4 關（未觸發爆量出貨警戒）
        if (momentumEval.isClimaxSellWarning) continue;

        // 第 3 關：無長上影線鎖單確認
        // 自當日最高價回落 < 2.0%，且現價位於當日振幅上半部 >= 0.65
        const dropFromHighPct =
          todayHigh > 0 ? Number((((todayHigh - curPrice) / todayHigh) * 100).toFixed(2)) : 0;
        const rangeSpan = todayHigh - todayLow;
        const intradayRangePos =
          rangeSpan > 0
            ? (curPrice - todayLow) / Math.max(0.01, rangeSpan)
            : curPrice >= todayHigh && changePercent > 0
            ? 1.0
            : 0;

        if (dropFromHighPct >= 2.0 || intradayRangePos < 0.65) continue;

        const entryLow = Number((curPrice * 0.99).toFixed(1));
        const entryHigh = Number((curPrice * 1.01).toFixed(1));
        const stopLoss =
          entry.stopLossPrice > 0 && entry.stopLossPrice < curPrice
            ? entry.stopLossPrice
            : Number((curPrice * 0.95).toFixed(1));

        confirmedList.push({
          symbol: entry.symbol,
          name: entry.name || getStockName(entry.symbol),
          price: curPrice,
          changePercent,
          volRatio: entry.volRatio,
          score: entry.score,
          alphaToday: entry.alphaToday,
          dropFromHighPct,
          intradayRangePosPct: Math.round(intradayRangePos * 100),
          entryRangeText: `$${entryLow} ~ $${entryHigh}`,
          stopLossPrice: stopLoss,
        });
      }

      const freshConfirmed = confirmedList
        .filter((c) => force || !lineScreenerAlertedToday.has(`${todayTaipeiDate}:CLOSE_PROBE:${c.symbol}`))
        .sort((a, b) => (b.score !== a.score ? b.score - a.score : b.alphaToday - a.alphaToday))
        .slice(0, 5);

      if (freshConfirmed.length === 0) {
        return {
          pushed: false,
          holdCashMode: false,
          marketNotStabilized: isMarketNotStabilized,
          isBearMarketBrake,
          count: 0,
          symbols: [],
          skippedReason:
            confirmedList.length > 0
              ? 'ALL_CLOSING_PROBE_ALREADY_NOTIFIED_TODAY'
              : 'NO_CLOSING_CONFIRMED_STOCKS',
          pushMode: 'DEFENSE_CLOSING_PROBE',
          preview: '',
        };
      }

      const stockLines = freshConfirmed.map((c, idx) => {
        const chgStr = `${c.changePercent >= 0 ? '+' : ''}${c.changePercent.toFixed(2)}%`;
        return (
          `${idx + 1}. ${c.symbol} ${c.name}｜$${c.price.toFixed(1)} (${chgStr})｜量比 ${c.volRatio.toFixed(1)}x｜評分 ${c.score}\n` +
          `   尾盤鎖單：自高點回落 -${c.dropFromHighPct.toFixed(1)}%｜日振幅位置 ${c.intradayRangePosPct}%\n` +
          `   試單區間：${c.entryRangeText}｜硬停損：$${c.stopLossPrice}`
        );
      });

      const message =
        `✅【尾盤確認・逆勢抗跌輕倉試單】(${todayTaipeiDate} ${taipeiTimeStr}・通過 4 關確認 ${freshConfirmed.length} 檔)\n\n` +
        `大盤狀態：${taiexNowText}｜20MA ${taiexMa20 > 0 ? taiexMa20.toLocaleString() : '—'}\n` +
        `⚠️ 倉位紀律：大盤仍處空方高震盪防護模式，建議半倉或 1/3 倉，嚴守停損！\n\n` +
        `${stockLines.join('\n\n')}`;

      const sent = await pushMessage(message);
      if (sent && !force) {
        for (const c of freshConfirmed) {
          lineScreenerAlertedToday.add(`${todayTaipeiDate}:CLOSE_PROBE:${c.symbol}`);
        }
        lineScreenerPushCountToday += 1;
      }
      if (sent) {
        console.log(
          `[LINE Screener] ✅ Sent 13:00 closing probe push for ${freshConfirmed.length} stocks (${freshConfirmed.map((c) => c.symbol).join(', ')}, force=${force}).`
        );
      }

      return {
        pushed: sent,
        holdCashMode: false,
        marketNotStabilized: isMarketNotStabilized,
        isBearMarketBrake,
        count: freshConfirmed.length,
        symbols: freshConfirmed.map((c) => c.symbol),
        pushMode: 'DEFENSE_CLOSING_PROBE',
        preview: message,
      };
    }

    // (b-1) 09:15 ~ 12:55（及非尾盤確認時段）：禁止直接買進推播，存入當日觀察名單並發送觀察提醒
    // 若大盤當日已系統性重挫 <= -2.0% 且未出量止跌，直接維持空手風控提醒不發觀察股
    if (taiexChangePct <= -2.0 && isMarketNotStabilized) {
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
          pushMode: 'HOLD_CASH',
          preview: '',
        };
      }
      const ma5Str = regime?.taiexMa5 ? regime.taiexMa5.toLocaleString() : '—';
      const ma20Str = taiexMa20 > 0 ? taiexMa20.toLocaleString() : '—';
      const message =
        `🛑【盤中風控快訊】大盤重挫未止跌，空手觀望 (${todayTaipeiDate} ${taipeiTimeStr})\n\n` +
        `加權指數：${taiexNowText}\n` +
        `關鍵均線：5MA ${ma5Str}｜20MA ${ma20Str}\n` +
        `操作紀律：大盤跌幅逾 -2.0% 且處於空方架構，嚴禁逆勢接刀，保持空手保護資金。`;

      const sent = await pushMessage(message);
      if (sent && !force) {
        lineScreenerAlertedToday.add(holdCashKey);
        lineScreenerPushCountToday += 1;
      }
      return {
        pushed: sent,
        holdCashMode: true,
        marketNotStabilized: true,
        isBearMarketBrake,
        count: 0,
        symbols: [],
        pushMode: 'HOLD_CASH',
        preview: message,
      };
    }

    const middayWatchCandidates: DefenseWatchPoolEntry[] = [];
    for (const s of screenerData.allStocks || []) {
      const symbol = String(s.symbol || '').trim();
      if (!symbol) continue;
      if (dispositionMap.has(symbol)) continue;
      if (s.entryTactic === 'BEARISH_BROKEN') continue;
      if (!passesLiquidityFilter(s.price, s.volumeAvg5d ?? 0)) continue;

      const volRatio = s.estVolumeRatio ?? s.volumeRatio ?? 0;
      const trustNet10d = s.trustNet10d ?? s.trustNetLots ?? 0;
      const foreignNet5d = s.foreignNet5d ?? s.foreignNetLots ?? 0;
      const momentumEval = evaluateMomentumSignal({
        price: s.price,
        openPrice: s.openPrice,
        prevClose: s.prevClose,
        dayHigh: s.dayHigh ?? s.price,
        changePercent: s.changePercent,
        ma5: s.ma5 ?? 0,
        ma20: s.ma20 ?? 0,
        bias20ma: s.bias20ma,
        volRatio,
        trustNet10d,
        foreignNet5d,
        revenueYoY: typeof s.revenueYoY === 'number' ? s.revenueYoY : null,
      });

      if (momentumEval.status !== 'ACTIONABLE_BUY') continue;
      if (momentumEval.isClimaxSellWarning) continue;

      const entryCenter = s.suggestedEntryPrice && s.suggestedEntryPrice > 0 ? s.suggestedEntryPrice : s.price;
      const rawStopLoss = Number(
        (s.stopLossPrice && s.stopLossPrice > 0
          ? s.stopLossPrice
          : s.trailingStopPrice || entryCenter * 0.95
        ).toFixed(1)
      );
      const stopLoss = rawStopLoss < entryCenter ? rawStopLoss : Number((entryCenter * 0.95).toFixed(1));
      const existing = defenseWatchPoolToday.get(symbol);

      const watchEntry: DefenseWatchPoolEntry = {
        symbol,
        name: (s.name || '').trim() || getStockName(symbol),
        price: s.price,
        openPrice: s.openPrice,
        prevClose: s.prevClose,
        dayHigh: s.dayHigh ?? s.price,
        dayLow: s.dayLow ?? s.todayLow,
        changePercent: s.changePercent,
        ma5: s.ma5 ?? 0,
        ma10: s.ma10 ?? 0,
        ma20: s.ma20 ?? 0,
        bias20ma: s.bias20ma,
        volRatio,
        volumeAvg5d: s.volumeAvg5d ?? 0,
        trustNet10d,
        foreignNet5d,
        revenueYoY: typeof s.revenueYoY === 'number' ? s.revenueYoY : null,
        score: s.buyRatingScore ?? 0,
        alphaToday: s.alphaToday ?? 0,
        suggestedEntryPrice: entryCenter,
        stopLossPrice: stopLoss,
        trailingStopPrice: s.trailingStopPrice,
        firstSeenTime: existing?.firstSeenTime || taipeiTimeStr,
      };

      defenseWatchPoolToday.set(symbol, watchEntry);
      middayWatchCandidates.push(watchEntry);
    }

    const freshWatch = middayWatchCandidates
      .filter((c) => force || !lineScreenerAlertedToday.has(`${todayTaipeiDate}:WATCH:${c.symbol}`))
      .sort((a, b) => (b.score !== a.score ? b.score - a.score : b.alphaToday - a.alphaToday))
      .slice(0, 5);

    if (freshWatch.length === 0) {
      // 若完全沒有達標觀察股且大盤未止跌，當日僅補發一次空手風控提醒
      if (middayWatchCandidates.length === 0 && isMarketNotStabilized) {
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
            pushMode: 'HOLD_CASH',
            preview: '',
          };
        }
        const ma5Str = regime?.taiexMa5 ? regime.taiexMa5.toLocaleString() : '—';
        const ma20Str = taiexMa20 > 0 ? taiexMa20.toLocaleString() : '—';
        const message =
          `🛑【盤中風控快訊】大盤尚未出量止跌，空手觀望 (${todayTaipeiDate} ${taipeiTimeStr})\n\n` +
          `加權指數：${taiexNowText}\n` +
          `關鍵均線：5MA ${ma5Str}｜20MA ${ma20Str}\n` +
          `操作紀律：大盤處於空頭架構且無強勢抗跌標的，系統不硬選，建議空手觀望等待帶量翻紅確認。`;

        const sent = await pushMessage(message);
        if (sent && !force) {
          lineScreenerAlertedToday.add(holdCashKey);
          lineScreenerPushCountToday += 1;
        }
        return {
          pushed: sent,
          holdCashMode: true,
          marketNotStabilized: true,
          isBearMarketBrake,
          count: 0,
          symbols: [],
          pushMode: 'HOLD_CASH',
          preview: message,
        };
      }

      return {
        pushed: false,
        holdCashMode: false,
        marketNotStabilized: isMarketNotStabilized,
        isBearMarketBrake,
        count: 0,
        symbols: [],
        skippedReason:
          middayWatchCandidates.length > 0
            ? 'ALL_DEFENSE_WATCH_ALREADY_NOTIFIED_TODAY'
            : 'NO_QUALIFIED_STOCKS',
        pushMode: 'DEFENSE_WATCH',
        preview: '',
      };
    }

    const defenseReason =
      isBelowMa20 && hasBearLevelAlertToday
        ? `加權低於 20MA (${taiexMa20.toLocaleString()}) 且今日已觸發大盤失守／測壓失敗警報`
        : isBelowMa20
        ? `加權現價低於 20MA 月線 (${taiexMa20.toLocaleString()})`
        : '今日已觸發大盤失守 Pivot／測壓失敗警報';

    const watchLines = freshWatch.map((c, idx) => {
      const chgStr = `${c.changePercent >= 0 ? '+' : ''}${c.changePercent.toFixed(2)}%`;
      return (
        `${idx + 1}. ${c.symbol} ${c.name}｜$${c.price.toFixed(1)} (${chgStr})｜量比 ${c.volRatio.toFixed(1)}x｜評分 ${c.score}\n` +
        `   狀態：已列入當日觀察名單（禁盤中追高，待 13:00 尾盤確認）｜參考停損：$${c.stopLossPrice}`
      );
    });

    const message =
      `⚠️【大盤月線下・盤中觀察名單】大盤空方高震盪，先列觀察不追高，待 13:00 尾盤確認 (${todayTaipeiDate} ${taipeiTimeStr})\n\n` +
      `大盤狀態：${taiexNowText}（${defenseReason}）\n` +
      `操作紀律：09:15~12:55 禁止直接進場追高，待 13:00 尾盤通過大盤與無長上影鎖單 4 關檢核後，再評估輕倉試單。\n\n` +
      `${watchLines.join('\n\n')}`;

    const sent = await pushMessage(message);
    if (sent && !force) {
      for (const c of freshWatch) {
        lineScreenerAlertedToday.add(`${todayTaipeiDate}:WATCH:${c.symbol}`);
      }
      lineScreenerPushCountToday += 1;
    }
    if (sent) {
      console.log(
        `[LINE Screener] ⚠️ Sent defense-mode midday watch list for ${freshWatch.length} stocks (${freshWatch.map((c) => c.symbol).join(', ')}, force=${force}).`
      );
    }

    return {
      pushed: sent,
      holdCashMode: false,
      marketNotStabilized: isMarketNotStabilized,
      isBearMarketBrake,
      count: freshWatch.length,
      symbols: freshWatch.map((c) => c.symbol),
      pushMode: 'DEFENSE_WATCH',
      preview: message,
    };
  }

  // =========================================================================
  // 模式 (a)：【多頭順風模式】（加權 >= 20MA 且當日未觸發大盤失守／測壓失敗警報）
  // =========================================================================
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

  // 1. 掃描強勢動能／波段認養池（v5.6.3 統一採用 evaluateMomentumSignal，僅推播 ACTIONABLE_BUY，並排除處置股）
  for (const s of screenerData.allStocks || []) {
    const symbol = String(s.symbol || '').trim();
    if (!symbol) continue;
    if (dispositionMap.has(symbol)) continue;
    if (s.entryTactic === 'BEARISH_BROKEN') continue;
    const alpha = s.alphaToday ?? 0;
    if (isBearMarketBrake && alpha <= 1.5) continue;

    if (!passesLiquidityFilter(s.price, s.volumeAvg5d ?? 0)) continue;

    const volRatio = s.estVolumeRatio ?? s.volumeRatio ?? 0;
    const trustNet10d = s.trustNet10d ?? s.trustNetLots ?? 0;
    const foreignNet5d = s.foreignNet5d ?? s.foreignNetLots ?? 0;

    const momentumEval = evaluateMomentumSignal({
      price: s.price,
      openPrice: s.openPrice,
      prevClose: s.prevClose,
      dayHigh: s.dayHigh ?? s.price,
      changePercent: s.changePercent,
      ma5: s.ma5 ?? 0,
      ma20: s.ma20 ?? 0,
      bias20ma: s.bias20ma,
      volRatio,
      trustNet10d,
      foreignNet5d,
      revenueYoY: typeof s.revenueYoY === 'number' ? s.revenueYoY : null,
    });

    if (momentumEval.status !== 'ACTIONABLE_BUY') continue;

    const isBreakoutSignal = (s.ma10 ?? 0) > 0 && (s.ma5 ?? 0) > (s.ma10 ?? 0) && (s.ma10 ?? 0) > (s.ma20 ?? 0);
    const isLaunchSignal = volRatio >= 1.3 && s.changePercent >= 1.5 && s.changePercent <= 5.0;

    const score = s.buyRatingScore ?? 0;
    const signalTags: string[] = ['🟢 強勢動能買點'];
    if (isLaunchSignal) signalTags.push('⚡ 帶量起漲');
    if (isBearMarketBrake) signalTags.push(`🛡️ 逆勢抗跌 Alpha +${alpha.toFixed(1)}%`);

    const entryCenter = s.suggestedEntryPrice && s.suggestedEntryPrice > 0 ? s.suggestedEntryPrice : s.price;
    const entryLow = Number((entryCenter * 0.99).toFixed(1));
    const entryHigh = Number((entryCenter * 1.015).toFixed(1));
    const entryRangeText = `$${entryLow} ~ $${entryHigh}`;
    const rawStopLoss = Number((s.stopLossPrice && s.stopLossPrice > 0 ? s.stopLossPrice : s.trailingStopPrice || entryCenter * 0.95).toFixed(1));
    const stopLoss = rawStopLoss < entryCenter ? rawStopLoss : Number((entryCenter * 0.95).toFixed(1));
    const displayName = (s.name || '').trim() || getStockName(symbol);

    candidateMap.set(symbol, {
      symbol,
      name: displayName,
      price: s.price,
      changePercent: s.changePercent,
      score,
      alphaToday: alpha,
      volRatio,
      isBreakoutSignal,
      isLaunchSignal,
      strategyTag: signalTags.join('｜'),
      entryRangeText,
      stopLossPrice: stopLoss,
    });
  }

  // 2. 掃描低基期轉型池 (需符合相同「必備底線 + 攻擊訊號 2 選 1」，並排除處置股)
  for (const t of turnaroundData.allStocks || []) {
    const symbol = String(t.symbol || '').trim();
    if (!symbol) continue;
    if (dispositionMap.has(symbol)) continue;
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
      pushMode: 'BULL_DIRECT',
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
    `${stockLines.join('\n\n')}`;

  const sent = await pushMessage(message);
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
    pushMode: 'BULL_DIRECT',
    preview: message,
  };
}

/**
 * v3.8.0：積極觀察清單 (Watch Radar) 盤中進場訊號自動巡檢與 LINE 推播 (09:05 ~ 13:25 每 5 分鐘)
 * 條件 1 (回測低接訊號)：現價回測至 targetEntryPrice ±1.5% 區間內且當日跌幅 > -2%
 * 條件 2 (出量起漲訊號)：當日漲幅落在 +1.5% ~ +5.0%、收紅 K (現價 >= 開盤價) 且預估量比 >= 1.2x
 */
export const watchRadarAvgVolCache = new Map<string, { date: string; avg5d: number }>();

export async function resolveAvg5dVolumeLots(symbol: string, itemAvg?: number): Promise<number> {
  const { getTaipeiDateString, getCachedAvg5dVolume, fetchWithTimeout, safeParseJsonResponse } = getDeps();
  if (itemAvg && itemAvg > 0) return itemAvg;
  const today = getTaipeiDateString();
  const cached = watchRadarAvgVolCache.get(symbol);
  if (cached && cached.date === today && cached.avg5d > 0) return cached.avg5d;

  // 從既有選股快取查找
  const fromCache = getCachedAvg5dVolume(symbol);
  if (fromCache && fromCache > 0) {
    watchRadarAvgVolCache.set(symbol, { date: today, avg5d: fromCache });
    return fromCache;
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

export async function checkWatchRadarAlertsAndNotify(options?: { force?: boolean }): Promise<{
  pushed: boolean;
  count: number;
  symbols: string[];
  preview: string;
}> {
  const {
    getTaipeiDateString,
    fetchBatchTWSEMisQuotes,
    getTaipeiMarketStatus,
    getStockName,
    fetchDispositionStockMap,
    fetchRealtimeTWSEIndices,
    fetchTaiexKeyLevels,
  } = getDeps();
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

  // v4.9.0 巡檢前先讀取當下大盤狀態（加權現價、漲跌幅、5MA、20MA、量能止跌與否）以啟動大盤空頭煞車
  const [quoteMap, dispositionMap, realtimeIndices] = await Promise.all([
    fetchBatchTWSEMisQuotes(symbols),
    fetchDispositionStockMap().catch(() => new Map<string, { symbol: string; period: string; reason: string }>()),
    fetchRealtimeTWSEIndices().catch(() => null),
  ]);
  const marketStatus = getTaipeiMarketStatus();

  let isMarketWeak = false;
  try {
    const taiex = realtimeIndices?.taiex;
    if (taiex && taiex.price > 0) {
      const levels = await fetchTaiexKeyLevels(taiex.price, taiex.tradeValue);
      const taiexPrice = Number(taiex.price);
      const taiexPrevClose = Number(taiex.prevClose || 0);
      const taiexChangePct =
        typeof taiex.changePercent === 'number' && !isNaN(taiex.changePercent)
          ? taiex.changePercent
          : taiexPrevClose > 0
          ? Number((((taiexPrice - taiexPrevClose) / taiexPrevClose) * 100).toFixed(2))
          : Number(levels.latestChangePct || 0);
      const taiexMa5 = Number(levels.ma5 || 0);
      const taiexMa20 = Number(levels.ma20 || 0);
      const taiexVolumeRatio5d =
        typeof levels.volumeRatio5d === 'number' && !isNaN(levels.volumeRatio5d)
          ? levels.volumeRatio5d
          : null;
      const hasStabilizationSignal =
        (taiexMa5 > 0 &&
          taiexPrice >= taiexMa5 &&
          taiexChangePct > 0 &&
          (taiexVolumeRatio5d === null || taiexVolumeRatio5d >= 0.85 || taiexChangePct >= 0.8)) ||
        (taiexChangePct >= 0.6 && (taiexVolumeRatio5d === null || taiexVolumeRatio5d >= 1.05));
      const isBearUnstabilized =
        taiexMa5 > 0 &&
        taiexMa20 > 0 &&
        taiexPrice < taiexMa5 &&
        taiexPrice < taiexMa20 &&
        !hasStabilizationSignal;
      isMarketWeak = isBearUnstabilized || taiexChangePct <= -1.0;
    }
  } catch (err: any) {
    console.warn('[LINE WatchRadar] Failed to evaluate TAIEX weakness brake:', err?.message || err);
  }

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
  const dispositionWarnings: Array<{ symbol: string; name: string; period: string; reason: string }> = [];

  for (const item of watchList) {
    const symbol = String(item.symbol || '').trim();
    if (!/^[1-9][0-9]{3}$/.test(symbol)) continue;

    // v4.8.0 官方處置股攔截：略過進場買點推播，改於當日僅推播一次處置警戒
    const disp = dispositionMap.get(symbol);
    if (disp) {
      const dispKey = `${todayTaipeiDate}:DISP:${symbol}`;
      if (force || !lineWatchRadarAlertedToday.has(dispKey)) {
        const q = quoteMap.get(symbol);
        dispositionWarnings.push({
          symbol,
          name: getStockName(symbol, item.name || q?.name),
          period: disp.period,
          reason: disp.reason,
        });
      }
      continue;
    }

    // v5.4.0 大盤空頭總閘門：當大盤弱勢未止跌 (isMarketWeak === true) 且非強制測試時，
    // 完全靜音所有買點與逆勢紅K推播（僅保留上方官方處置股警戒提醒），徹底貫徹「大盤未止跌不進單」紀律
    if (isMarketWeak && !force) {
      continue;
    }

    const dedupKey = `${todayTaipeiDate}:${symbol}`;
    if (!force && lineWatchRadarAlertedToday.has(dedupKey)) continue;

    const q = quoteMap.get(symbol);
    if (!q || q.price <= 0) continue;

    const price = q.price;
    const prevClose = q.prevClose > 0 ? q.prevClose : price;
    const changePercent = Number((((price - prevClose) / prevClose) * 100).toFixed(2));
    const hasValidOpen = Boolean(q.open && q.open > 0);
    const openPrice = hasValidOpen ? q.open : prevClose;

    // v5.6.3 過熱追高防呆：若 20MA 正乖離率超過 +12.0%，強制略過進場提醒
    const cachedMa20 =
      typeof (item as any).ma20 === 'number' && (item as any).ma20 > 0
        ? Number((item as any).ma20)
        : getDeps().getCachedStockMa20?.(symbol);
    if (typeof cachedMa20 === 'number' && cachedMa20 > 0) {
      const bias20ma = Number((((price - cachedMa20) / cachedMa20) * 100).toFixed(2));
      if (bias20ma > 12.0) {
        continue;
      }
    }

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

    // 正常多頭盤 (isMarketWeak === false，或手動 force 測試) 保留原本的「回測低接紅K止跌」與「+1.5% ~ +5.0% 出量起漲」推播邏輯
    // 1) 回測低接訊號（當日紅 K 止跌確認：changePercent >= 0 且若有開盤價須 price >= openPrice）
    if (item.targetEntryPrice > 0) {
      const distPct = Math.abs(((price - item.targetEntryPrice) / item.targetEntryPrice) * 100);
      const isRedKStopDrop = changePercent >= 0 && (!hasValidOpen || price >= q.open);
      if (distPct <= 1.5 && isRedKStopDrop) {
        reasons.push(
          `回測低接訊號（距目標進場 $${item.targetEntryPrice} 僅 ${distPct.toFixed(2)}%，紅K止跌守穩）`
        );
      }
    }

    // 2) 出量起漲訊號：當日漲幅落在 +1.5% ~ +5.0%、收紅 K (現價 >= 開盤價) 且預估量比 >= 1.2x
    if (changePercent >= 1.5 && changePercent <= 5.0 && price >= openPrice && estVolumeRatio >= 1.2) {
      reasons.push(`出量起漲訊號（紅 K 漲 ${changePercent >= 0 ? '+' : ''}${changePercent}%、預估量比 ${estVolumeRatio}x）`);
    }

    if (reasons.length > 0) {
      // v4.8.0 推播前強制防呆：若 stopLossPrice >= targetEntryPrice，自動重算為 Math.min(targetEntryPrice, price) * 0.95
      let safeStopLoss = Number(item.stopLossPrice || 0);
      if (
        item.targetEntryPrice > 0 &&
        (safeStopLoss <= 0 || safeStopLoss >= item.targetEntryPrice)
      ) {
        safeStopLoss = Number((Math.min(item.targetEntryPrice, price) * 0.95).toFixed(1));
      }

      triggered.push({
        symbol,
        name: getStockName(symbol, item.name || q.name),
        price,
        changePercent,
        targetEntryPrice: item.targetEntryPrice,
        stopLossPrice: safeStopLoss,
        estVolumeRatio,
        reasons,
      });
    }
  }

  if (triggered.length === 0 && dispositionWarnings.length === 0) {
    if (isMarketWeak && !force) {
      console.log('[LINE WatchRadar] 🛡️ 大盤弱勢未止跌，已暫停積極觀察清單進場推播。');
      return {
        pushed: false,
        count: 0,
        symbols: [],
        preview: '大盤弱勢未止跌，已暫停積極觀察清單進場推播',
      };
    }
    return { pushed: false, count: 0, symbols: [], preview: '' };
  }

  const taipeiTimeStr = new Date().toLocaleTimeString('zh-TW', {
    timeZone: 'Asia/Taipei',
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
  });

  const sections: string[] = [];

  if (triggered.length > 0) {
    const blocks = triggered.map((t, idx) => {
      const chgStr = `${t.changePercent >= 0 ? '+' : ''}${t.changePercent.toFixed(2)}%`;
      const stopStr = t.stopLossPrice > 0 ? `$${t.stopLossPrice}` : '依 20MA / -7% 防守';
      return (
        `${idx + 1}. ${t.symbol} ${t.name}｜現價 $${t.price.toFixed(2)} (${chgStr})\n` +
        `   觸發：${t.reasons.join(' ＋ ')}\n` +
        `   防守價：${stopStr}${t.targetEntryPrice > 0 ? `｜觀察進場價：$${t.targetEntryPrice}` : ''}`
      );
    });
    sections.push(
      `🎯【積極觀察股・進場訊號觸發】(${todayTaipeiDate} ${taipeiTimeStr})${
        isMarketWeak ? '\n⚠️（強制測試模式｜目前大盤偏弱，常態巡檢已自動靜音）' : ''
      }\n\n${blocks.join('\n\n')}`
    );
  }

  if (dispositionWarnings.length > 0) {
    const dispLines = dispositionWarnings.map(
      (d) => `• ${d.symbol} ${d.name}｜🚨 處置股警戒（${d.period}），已自動暫停買點推播，請留意分盤流動性風險`
    );
    sections.push(`🚨【積極觀察清單・處置股提醒】(${todayTaipeiDate} ${taipeiTimeStr})\n${dispLines.join('\n')}`);
  }

  const message = sections.join('\n\n');

  const sent = await sendLinePushMessage(message);
  if (sent && !force) {
    for (const t of triggered) {
      lineWatchRadarAlertedToday.add(`${todayTaipeiDate}:${t.symbol}`);
    }
    for (const d of dispositionWarnings) {
      lineWatchRadarAlertedToday.add(`${todayTaipeiDate}:DISP:${d.symbol}`);
    }
  }
  if (sent) {
    console.log(
      `[LINE WatchRadar] 🎯 Sent alert (entry=${triggered.length}, disposition=${dispositionWarnings.length}, force=${force}).`
    );
  }

  return {
    pushed: sent,
    count: triggered.length + dispositionWarnings.length,
    symbols: [...triggered.map((t) => t.symbol), ...dispositionWarnings.map((d) => d.symbol)],
    preview: message,
  };
}

/**
 * v5.6.0：大盤盤中預估全天量（億元）推算（09:00 ~ 13:30 共 270 分鐘，開盤前 30/60 分鐘套用早盤 U 型權重係數避免過度高估）
 */
function estimateTaiexFullDayTurnoverBillion(
  cumTurnoverBillion: number,
  elapsedMinutes: number,
  isIntradayTrading: boolean
): number {
  if (!isIntradayTrading || elapsedMinutes >= 270) {
    return Number(cumTurnoverBillion.toFixed(1));
  }
  const elapsed = Math.max(1, Math.min(270, elapsedMinutes));
  const rawEst = (cumTurnoverBillion / elapsed) * 270;
  let adjusted = rawEst;
  if (elapsed <= 15) {
    adjusted = rawEst / 2.2;
  } else if (elapsed <= 30) {
    adjusted = rawEst / 1.65;
  } else if (elapsed <= 60) {
    adjusted = rawEst / 1.3;
  }
  return Number(Math.max(cumTurnoverBillion, adjusted).toFixed(1));
}

/**
 * v5.6.0：取得上市大盤近 5 個已結算交易日平均成交金額（億元）
 * 優先沿用 liveLevels 的 TWD 成交金額（若 >= 500 億），否則抓取證交所免費官方 FMTQIK 每日市場成交資訊並按日快取（零 FinMind 額度消耗）。
 */
async function resolveTaiexAvg5dTurnoverBillion(
  todayTaipeiDate: string,
  liveLevels: any
): Promise<number | null> {
  if (
    taiexAvg5dTurnoverCache &&
    taiexAvg5dTurnoverCache.date === todayTaipeiDate &&
    taiexAvg5dTurnoverCache.avg5dBillion > 0
  ) {
    return taiexAvg5dTurnoverCache.avg5dBillion;
  }

  if (
    liveLevels &&
    typeof liveLevels.avg5dVolume === 'number' &&
    !isNaN(liveLevels.avg5dVolume) &&
    liveLevels.avg5dVolume >= 5e10
  ) {
    const avg5dBillion = Number((liveLevels.avg5dVolume / 1e8).toFixed(1));
    taiexAvg5dTurnoverCache = { date: todayTaipeiDate, avg5dBillion };
    return avg5dBillion;
  }

  const { fetchWithTimeout, safeParseJsonResponse } = getDeps();
  const [yStr, mStr] = todayTaipeiDate.split('-');
  const year = parseInt(yStr, 10);
  const month = parseInt(mStr, 10);
  if (!year || !month) return null;

  const parseMonthFmtqik = async (y: number, m: number): Promise<Array<{ isoDate: string; billion: number }>> => {
    const dateParam = `${y}${String(m).padStart(2, '0')}01`;
    const url = `https://www.twse.com.tw/rwd/zh/afterTrading/FMTQIK?date=${dateParam}&response=json`;
    const res = await fetchWithTimeout(url, { headers: { 'User-Agent': 'Mozilla/5.0' } }, 8000);
    if (!res.ok) return [];
    const json = await safeParseJsonResponse(res, 'TWSE-FMTQIK');
    const rows: any[] = Array.isArray(json?.data) ? json.data : [];
    const parsed: Array<{ isoDate: string; billion: number }> = [];
    for (const row of rows) {
      if (!Array.isArray(row) || row.length < 3) continue;
      const rocDate = String(row[0] || '').trim();
      const parts = rocDate.split('/');
      if (parts.length !== 3) continue;
      const rocY = parseInt(parts[0], 10);
      const mm = parts[1].padStart(2, '0');
      const dd = parts[2].padStart(2, '0');
      if (!rocY || isNaN(rocY)) continue;
      const isoDate = `${rocY + 1911}-${mm}-${dd}`;
      if (isoDate >= todayTaipeiDate) continue; // 僅取今日以前之已結算交易日
      const rawTwd = Number(String(row[2] || '').replace(/,/g, ''));
      if (!isNaN(rawTwd) && rawTwd > 0) {
        parsed.push({ isoDate, billion: rawTwd / 1e8 });
      }
    }
    return parsed;
  };

  try {
    let entries = await parseMonthFmtqik(year, month);
    if (entries.length < 5) {
      const prevYear = month === 1 ? year - 1 : year;
      const prevMonth = month === 1 ? 12 : month - 1;
      const prevEntries = await parseMonthFmtqik(prevYear, prevMonth);
      entries = [...prevEntries, ...entries];
    }
    entries.sort((a, b) => a.isoDate.localeCompare(b.isoDate));
    const recent5 = entries.slice(-5);
    if (recent5.length >= 3) {
      const avg5dBillion = Number(
        (recent5.reduce((sum, item) => sum + item.billion, 0) / recent5.length).toFixed(1)
      );
      if (avg5dBillion > 0) {
        taiexAvg5dTurnoverCache = { date: todayTaipeiDate, avg5dBillion };
        return avg5dBillion;
      }
    }
  } catch (err: any) {
    console.warn('[LINE TAIEX Levels] Failed to fetch TWSE FMTQIK 5d avg turnover:', err?.message || err);
  }

  return null;
}

/**
 * v3.8.0 / v5.6.0：大盤關鍵點位（突破壓力 / 測壓失敗 / 跌破支撐）盤中 LINE/Telegram 即時警報 (09:15 ~ 13:25 每 5 分鐘)
 * 讀取 Fugle IX0001 即時 price / high / low / tradeValue 對照當日鎖定 R1 / R2 / Pivot / S1 / 5MA / 20MA（每事件單日最多推播 1 次）
 */
export async function checkTaiexKeyLevelsAndNotify(options?: { force?: boolean }): Promise<{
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
    ma5: number;
    ma20: number;
  } | null;
  preview: string;
}> {
  const {
    getTaipeiDateString,
    getTaipeiMarketStatus,
    fetchRealtimeTWSEIndices,
    fetchTaiexKeyLevels,
    fetchBatchTWSEMisQuotes,
    getStockName,
  } = getDeps();

  const force = Boolean(options?.force);
  const todayTaipeiDate = getTaipeiDateString();
  const marketStatus = getTaipeiMarketStatus();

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

  // 每日鎖定一次 R1 / R2 / Pivot / S1 / 5MA / 20MA，確保盤中判定基準一致不飄移；同時即時計算盤中預估量能比
  const liveLevels = await fetchTaiexKeyLevels(taiex.price, taiex.tradeValue).catch(() => null);
  if (!dailyLockedTaiexLevels || dailyLockedTaiexLevels.date !== todayTaipeiDate) {
    if (liveLevels && liveLevels.pivotPoint > 0) {
      dailyLockedTaiexLevels = {
        date: todayTaipeiDate,
        pivotPoint: liveLevels.pivotPoint,
        resistance1: liveLevels.resistance1,
        resistance2: liveLevels.resistance2,
        support1: liveLevels.support1,
        ma5: typeof liveLevels.ma5 === 'number' && liveLevels.ma5 > 0 ? liveLevels.ma5 : 0,
        ma20: liveLevels.ma20,
      };
    }
  } else if (liveLevels && typeof liveLevels.ma5 === 'number' && liveLevels.ma5 > 0) {
    dailyLockedTaiexLevels.ma5 = liveLevels.ma5;
  }

  if (!dailyLockedTaiexLevels) {
    return { pushed: false, events: [], snapshot: null, preview: '' };
  }

  const { pivotPoint, resistance1, resistance2, support1, ma20 } = dailyLockedTaiexLevels;
  const ma5 = Number(
    (liveLevels && typeof liveLevels.ma5 === 'number' && liveLevels.ma5 > 0
      ? liveLevels.ma5
      : dailyLockedTaiexLevels.ma5 || 0
    ).toFixed(1)
  );
  const price = Number(taiex.price.toFixed(1));
  const high = Number((taiex.high && taiex.high > 0 ? Math.max(taiex.high, price) : price).toFixed(1));
  const low = Number((taiex.low && taiex.low > 0 ? Math.min(taiex.low, price) : price).toFixed(1));
  const taiexNowText = formatTaiexNowText({
    price,
    change: taiex.change,
    changePercent: taiex.changePercent,
    prevClose: taiex.prevClose,
  });
  const liveVolRatio5d =
    liveLevels && typeof liveLevels.volumeRatio5d === 'number' && !isNaN(liveLevels.volumeRatio5d) && liveLevels.volumeRatio5d > 0
      ? liveLevels.volumeRatio5d
      : null;

  const snapshot = { price, high, low, pivotPoint, resistance1, resistance2, support1, ma5, ma20 };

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

  const triggeredAlerts: Array<{ key: string; code: string; text: string; extraKeys?: string[] }> = [];

  // v5.6.3 先行計算自高點回落比例與測壓失敗條件（完全移除固定 150 點門檻，純採 pullbackPct >= 1.2% 比例門檻）
  const rejectKey = `${todayTaipeiDate}:REJECT_RESISTANCE`;
  const rejectHigherThanR1Key = `${todayTaipeiDate}:REJECT_HIGHER_THAN_R1`;
  const resistanceCandidates = [
    { label: 'R2 重壓', level: resistance2 },
    { label: 'R1 壓力', level: resistance1 },
    { label: '20MA 月線', level: ma20 },
  ].filter((r) => r.level > 0);
  const rejectedTarget = resistanceCandidates.find((r) => high >= r.level && price < r.level);
  const pullbackPts = Number((high - price).toFixed(1));
  const pullbackPct = high > 0 ? Number((((high - price) / high) * 100).toFixed(2)) : 0;
  const isPullbackWarning = pullbackPct >= 1.2;
  const isRejectionTriggered = Boolean(rejectedTarget && isPullbackWarning);

  // 1) ⚠️ 測壓失敗警報優先判定：盤中高點曾觸及或突破 R2 / R1 / 20MA，且自高點拉回 >= 1.2% 並跌回壓力之下
  if (isRejectionTriggered && rejectedTarget) {
    if (force || !lineTaiexLevelAlertedToday.has(rejectKey)) {
      const extraKeys: string[] = [];
      if (resistance1 > 0 && rejectedTarget.level > resistance1) {
        extraKeys.push(rejectHigherThanR1Key);
      }
      triggeredAlerts.push({
        key: rejectKey,
        code: 'REJECT_RESISTANCE',
        text: `⚠️【大盤測壓失敗】高點 ${high} 遇壓（${rejectedTarget.label} ${rejectedTarget.level}）拉回，${taiexNowText}（自高點回落 ${Math.round(pullbackPts)} 點 / -${pullbackPct}%，留長上影線），建議獲利持股分批減碼`,
        extraKeys,
      });
    }
  }

  // 2) 🟢 突破壓力確認：互斥防護
  //    - 同一輪若已觸發測壓失敗，或自高點回落 >= 1.2%，一律禁止觸發突破壓力警報
  //    - 若當日已發過更高位階（例如 R2）測壓失敗警報，禁止後續再發低位階 R1 突破警報
  const r2Key = `${todayTaipeiDate}:BREAKOUT_R2`;
  const r1Key = `${todayTaipeiDate}:BREAKOUT_R1`;
  const hasRejectedHigherThanR1Today =
    lineTaiexLevelAlertedToday.has(rejectHigherThanR1Key) ||
    Boolean(isRejectionTriggered && rejectedTarget && resistance1 > 0 && rejectedTarget.level > resistance1);

  if (!isRejectionTriggered && !isPullbackWarning) {
    if (resistance2 > 0 && (taiexBreakoutStreak.r2Count >= 2 || (force && price >= resistance2 * 1.002))) {
      if (force || !lineTaiexLevelAlertedToday.has(r2Key)) {
        triggeredAlerts.push({
          key: r2Key,
          code: 'BREAKOUT_R2',
          text: `🟢【大盤突破壓力】加權站穩第二重壓 R2 (${resistance2} 點，${taiexNowText}，已連續站穩 10 分鐘)，多單可續抱觀察`,
        });
      }
    } else if (
      !hasRejectedHigherThanR1Today &&
      resistance1 > 0 &&
      (taiexBreakoutStreak.r1Count >= 2 || (force && price >= resistance1 * 1.002))
    ) {
      if (force || !lineTaiexLevelAlertedToday.has(r1Key)) {
        triggeredAlerts.push({
          key: r1Key,
          code: 'BREAKOUT_R1',
          text: `🟢【大盤突破壓力】加權站穩第一壓力 R1 (${resistance1} 點，${taiexNowText}，已連續站穩 10 分鐘)，多單可續抱觀察`,
        });
      }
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
        text: `🛑【大盤失守支撐】加權跌破關鍵支撐 S1 (${support1} 點，${taiexNowText})，啟動防守減碼紀律`,
      });
    }
  } else if (pivotPoint > 0 && price <= pivotPoint * 0.998) {
    if (force || !lineTaiexLevelAlertedToday.has(breakPivotKey)) {
      triggeredAlerts.push({
        key: breakPivotKey,
        code: 'BREAK_PIVOT',
        text: `🛑【大盤失守支撐】加權跌破多空分水嶺 Pivot (${pivotPoint} 點，${taiexNowText})，啟動防守減碼紀律`,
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

  // v5.6.0：依盤中已開盤分鐘數（09:00 ~ 13:30 共 270 分鐘，含早盤權重校正）推算預估全天量（億元）與五日均量倍數（volRatio5d）
  const cumTurnoverBillion: number | null =
    typeof taiex.tradeValue === 'number' && !isNaN(taiex.tradeValue) && taiex.tradeValue > 0
      ? Number((taiex.tradeValue / 1e8).toFixed(1))
      : typeof taiex.volume === 'number' && !isNaN(taiex.volume) && taiex.volume > 0
      ? Number(Number(taiex.volume).toFixed(1))
      : null;

  const estFullDayTurnoverBillion: number | null =
    cumTurnoverBillion !== null && cumTurnoverBillion > 0
      ? estimateTaiexFullDayTurnoverBillion(
          cumTurnoverBillion,
          Number(marketStatus?.elapsed || 270),
          Boolean(marketStatus?.isIntradayTrading)
        )
      : null;

  const avg5dTurnoverBillion =
    estFullDayTurnoverBillion !== null
      ? await resolveTaiexAvg5dTurnoverBillion(todayTaipeiDate, liveLevels)
      : null;

  const volRatio5d: number | null =
    estFullDayTurnoverBillion !== null && avg5dTurnoverBillion !== null && avg5dTurnoverBillion > 0
      ? Number((estFullDayTurnoverBillion / avg5dTurnoverBillion).toFixed(2))
      : liveVolRatio5d;

  const volumeStatusLine =
    cumTurnoverBillion !== null && estFullDayTurnoverBillion !== null
      ? `📈 盤中量能快訊：累計成交約 ${cumTurnoverBillion.toLocaleString('en-US', { minimumFractionDigits: 1, maximumFractionDigits: 1 })} 億｜預估全天約 ${Math.round(estFullDayTurnoverBillion).toLocaleString('en-US')} 億${volRatio5d !== null ? `（約 ${volRatio5d.toFixed(2)}x 五日均量）` : ''}`
      : volRatio5d !== null
      ? `📈 盤中預估量能：約 ${volRatio5d.toFixed(2)}x 五日均量`
      : `📈 盤中預估量能：待交易所量能更新`;

  const volThresholdBullet =
    estFullDayTurnoverBillion !== null && volRatio5d !== null
      ? `• 預估全天量約 ${Math.round(estFullDayTurnoverBillion).toLocaleString('en-US')} 億（約 ${volRatio5d.toFixed(2)}x 五日均量，${volRatio5d >= 1.2 ? '✅達' : '⏳未達'} 1.2x 出量門檻）`
      : volRatio5d !== null
      ? `• 預估量比約 ${volRatio5d.toFixed(2)}x 五日均量（${volRatio5d >= 1.2 ? '✅達' : '⏳未達'} 1.2x 出量門檻）`
      : estFullDayTurnoverBillion !== null
      ? `• 預估全天量約 ${Math.round(estFullDayTurnoverBillion).toLocaleString('en-US')} 億（五日均量資料更新中）`
      : `• 預估全天量：待交易所量能更新`;

  const ma5Display = ma5 > 0 ? ma5.toLocaleString('en-US', { minimumFractionDigits: 1, maximumFractionDigits: 1 }) : '—';
  const ma5ThresholdBullet =
    ma5 > 0
      ? `• 均線狀態：${price >= ma5 ? '✅已站上' : '❌仍低於'} 5MA（${ma5Display}）`
      : `• 均線狀態：5MA 資料更新中`;

  const thresholdCheckSection =
    `📊 轉折門檻檢核：\n` +
    `${volThresholdBullet}\n` +
    `${ma5ThresholdBullet}`;

  const message =
    `📡【大盤關鍵點位即時警報】(${todayTaipeiDate} ${taipeiTimeStr})\n\n` +
    `${triggeredAlerts.map((a) => a.text).join('\n\n')}\n\n` +
    `📊 今日點位基準：R2 ${resistance2}｜R1 ${resistance1}｜Pivot ${pivotPoint}｜S1 ${support1}\n` +
    `${volumeStatusLine}\n` +
    `${thresholdCheckSection}` +
    portfolioSection;

  const sent = await sendLinePushMessage(message);
  if (sent && !force) {
    for (const a of triggeredAlerts) {
      lineTaiexLevelAlertedToday.add(a.key);
      if (a.extraKeys) {
        for (const ek of a.extraKeys) {
          lineTaiexLevelAlertedToday.add(ek);
        }
      }
      if (a.code === 'BREAKOUT_R2') {
        lineTaiexLevelAlertedToday.add(r1Key);
      }
      // v4.9.0：跌破 S1 同時鎖定當日 BREAK_PIVOT，避免盤中小反彈站回 S1 但仍在 Pivot 下方時重複誤報
      if (a.code === 'BREAK_S1') {
        lineTaiexLevelAlertedToday.add(breakPivotKey);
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

// =========================================================================
// v5.7.0 微台指（TMF）關鍵價位與突發急動 Telegram 作戰卡推播引擎
// =========================================================================
export interface CheckFuturesNotifyOptions {
  force?: boolean;
  nowTime?: { isWeekday: boolean; hour: number; minute: number };
  nowMs?: number;
  cooldownState?: FuturesAlertCooldownState;
  pushSender?: (text: string) => Promise<boolean>;
}

export interface CheckFuturesNotifyResult {
  pushed: boolean;
  alertType: 'KEY_LEVEL' | 'SUDDEN_MOVE' | 'BOTH' | 'NONE';
  skippedReason?: string;
  tradingWindow: FuturesTradingWindowStatus;
  dailyDirection?: FuturesDailyDirection;
  dailyDirectionLabel?: string;
  currentPrice?: number;
  keyLevelCard?: FuturesBattleCard | null;
  suddenMove?: FuturesSuddenMoveAlert | null;
  blockedByCooldownKeys: string[];
  preview: string;
}

/**
 * 檢查微台指（TMF / WTX&）關鍵價位觸發與 15 分鐘急動異動，並於有效監控時段推播 Telegram 作戰卡
 * - 有效監控時段（台北時間 UTC+8）：
 *   日盤 09:05 ~ 13:35｜夜盤黃金時段 15:00 ~ 23:30（週一至週五）
 * - 自動靜音時段（除非 force = true）：
 *   08:45 ~ 09:05（開盤假訊號）、22:30 ~ 22:45（美股開盤洗盤）、00:00 ~ 05:00（深夜免打擾）
 */
export async function checkFuturesKeyLevelAndNotify(
  options?: CheckFuturesNotifyOptions
): Promise<CheckFuturesNotifyResult> {
  const { getTaipeiDateString, getTaipeiMarketStatus } = getDeps();
  const force = Boolean(options?.force);
  const nowMs = typeof options?.nowMs === 'number' ? options.nowMs : Date.now();
  const marketStatus = getTaipeiMarketStatus();

  const effectiveTime = options?.nowTime || {
    isWeekday: Boolean(marketStatus?.isWeekday),
    hour: Number(marketStatus?.hour ?? 0),
    minute: Number(marketStatus?.minute ?? 0),
  };

  const tradingWindow = evaluateFuturesTradingWindow(effectiveTime);

  // 1. 非手動測試時，嚴格遵守有效監控時段與自動靜音區間
  if (!force && !tradingWindow.isActive) {
    return {
      pushed: false,
      alertType: 'NONE',
      skippedReason: tradingWindow.muteReason || tradingWindow.label,
      tradingWindow,
      blockedByCooldownKeys: [],
      preview: '',
    };
  }

  // 2. 取得即時微台指／台指期、日 K 關鍵線與 60 分 K 技術結構快照
  const snapshot = await getFuturesRadarSnapshot(force);
  if (!snapshot || snapshot.price <= 0) {
    return {
      pushed: false,
      alertType: 'NONE',
      skippedReason: 'NO_VALID_FUTURES_QUOTE',
      tradingWindow,
      blockedByCooldownKeys: [],
      preview: '',
    };
  }

  // 3. 執行純邏輯警戒帶（±60 點）＋15 分鐘急動（>=150 點）＋60 分鐘冷卻／80 點重武裝評估
  const evalResult = evaluateFuturesKeyLevelAlert(
    {
      currentPrice: snapshot.price,
      dailyClose: snapshot.dailyLevels.latestClose,
      dailyMa20: snapshot.dailyLevels.ma20,
      dailyPrevMa20: snapshot.dailyLevels.prevMa20,
      dailyLevels: {
        pivotPoint: snapshot.dailyLevels.pivotPoint,
        resistance1: snapshot.dailyLevels.resistance1,
        support1: snapshot.dailyLevels.support1,
        prevHigh: snapshot.dailyLevels.prevHigh,
        prevLow: snapshot.dailyLevels.prevLow,
      },
      indicators60m: {
        ma5: snapshot.indicators60m.ma5,
        ma20: snapshot.indicators60m.ma20,
        ma60: snapshot.indicators60m.ma60,
        atr14: snapshot.indicators60m.atr14,
        volRatio: snapshot.indicators60m.volRatio,
      },
      nowMs,
      force,
    },
    options?.cooldownState || futuresAlertCooldownState
  );

  if (!evalResult.triggered) {
    return {
      pushed: false,
      alertType: 'NONE',
      skippedReason:
        evalResult.blockedByCooldownKeys.length > 0
          ? `COOLDOWN_LOCKED:${evalResult.blockedByCooldownKeys.join(',')}`
          : 'NO_KEY_LEVEL_IN_BAND',
      tradingWindow,
      dailyDirection: evalResult.dailyDirection,
      dailyDirectionLabel: evalResult.dailyDirectionLabel,
      currentPrice: snapshot.price,
      keyLevelCard: null,
      suddenMove: null,
      blockedByCooldownKeys: evalResult.blockedByCooldownKeys,
      preview: '',
    };
  }

  const todayDate = getTaipeiDateString(new Date(nowMs));
  const message = formatFuturesBattleCardForTelegram({
    dateStr: todayDate,
    timeStr: tradingWindow.taipeiTimeStr,
    currentPrice: snapshot.price,
    dailyDirectionLabel: evalResult.dailyDirectionLabel,
    dailyMa20: snapshot.dailyLevels.ma20,
    indicators60m: {
      ma5: snapshot.indicators60m.ma5,
      atr14: snapshot.indicators60m.atr14,
      volRatio: snapshot.indicators60m.volRatio,
    },
    card: evalResult.keyLevelCard,
    suddenMove: evalResult.suddenMove,
    isManualTest: force,
  });

  const sender = options?.pushSender || sendLinePushMessage;
  const pushed = await sender(message);

  const alertType: CheckFuturesNotifyResult['alertType'] =
    evalResult.keyLevelCard && evalResult.suddenMove
      ? 'BOTH'
      : evalResult.suddenMove
      ? 'SUDDEN_MOVE'
      : 'KEY_LEVEL';

  if (pushed) {
    console.log(
      `[Futures Radar Notify] ⚡ Sent ${alertType} battle card (${snapshot.symbol} @ ${snapshot.price}, force=${force}).`
    );
  }

  return {
    pushed,
    alertType,
    skippedReason: pushed ? undefined : 'PUSH_SEND_FAILED',
    tradingWindow,
    dailyDirection: evalResult.dailyDirection,
    dailyDirectionLabel: evalResult.dailyDirectionLabel,
    currentPrice: snapshot.price,
    keyLevelCard: evalResult.keyLevelCard,
    suddenMove: evalResult.suddenMove,
    blockedByCooldownKeys: evalResult.blockedByCooldownKeys,
    preview: message,
  };
}

