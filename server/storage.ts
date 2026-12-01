import 'dotenv/config';
import path from 'path';
import fs from 'fs';
import { createClient, SupabaseClient } from '@supabase/supabase-js';

// -------------------------------------------------------------------------
// Supabase Configuration & Client Initialization
// -------------------------------------------------------------------------
export const SUPABASE_URL = (
  process.env.SUPABASE_URL ||
  process.env.VITE_SUPABASE_URL ||
  process.env.NEXT_PUBLIC_SUPABASE_URL ||
  process.env.SUPABASE_PROJECT_URL ||
  ''
)
  .trim()
  .replace(/\/+$/, '');

export const SUPABASE_KEY = (
  process.env.SUPABASE_KEY ||
  process.env.SUPABASE_SERVICE_ROLE_KEY ||
  process.env.SUPABASE_ANON_KEY ||
  process.env.VITE_SUPABASE_KEY ||
  process.env.VITE_SUPABASE_ANON_KEY ||
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||
  ''
).trim();

let supabaseClient: SupabaseClient | null = null;
if (SUPABASE_URL && SUPABASE_KEY) {
  try {
    supabaseClient = createClient(SUPABASE_URL, SUPABASE_KEY, {
      auth: { persistSession: false },
    });
    console.log(`[Supabase] Initialized Supabase client for ${SUPABASE_URL}`);
  } catch (e) {
    console.error('[Supabase] Failed to initialize Supabase client:', e);
  }
} else {
  console.log(
    '[Supabase] SUPABASE_URL / SUPABASE_KEY not set. Using local disk & localStorage high-availability fallback.'
  );
}

export const supabase: SupabaseClient | null = supabaseClient;

// -------------------------------------------------------------------------
// Shared Types for User Data & Briefings Storage
// -------------------------------------------------------------------------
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

export interface PortfolioItem {
  id: string;
  symbol: string;
  name: string;
  entryPrice: number;
  sharesLots: number;
  feeDiscount: number;
  stopLossPrice: number;
  targetPrice: number;
  entryDate: string;
  strategyType: string;
  notes?: string;
}

export interface TradeRecord {
  id: string;
  symbol: string;
  name: string;
  strategyType: string;
  entryPrice: number;
  exitPrice: number;
  sharesLots: number;
  entryDate: string;
  exitDate: string;
  exitType: string;
  realizedPL: number;
  returnPct: number;
  holdingDays: number;
  feeDiscount: number;
  feeCostTotal: number;
  netPL: number;
  netReturnPct: number;
  notes?: string;
}

export interface WatchRadarItem {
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

export interface UserStoreData {
  initialCapital: number;
  portfolio: any[];
  tradeHistory: any[];
  watchRadarList: WatchRadarItem[];
}

// Stock name fallback resolver injected by server.ts so storage stays decoupled from market dictionary
let stockNameResolver: (symbol: string) => string = (symbol) => symbol;
export function registerStockNameResolver(fn: (symbol: string) => string) {
  stockNameResolver = fn;
}

// -------------------------------------------------------------------------
// Local Disk Fallback Constants & Helpers
// -------------------------------------------------------------------------
export const USER_PORTFOLIO_STORE_FILE = path.join(process.cwd(), '.user_portfolio_store.json');
export const PORTFOLIO_DISK_CACHE_FILE = path.join(process.cwd(), '.cached_portfolio.json');
export const WATCHLIST_BRIEFING_CACHE_FILE = path.join(process.cwd(), '.daily_watchlist_briefing_cache.json');

export function sanitizeWatchRadarList(
  raw: any,
  resolveName: (symbol: string) => string = stockNameResolver
): WatchRadarItem[] {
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
      name: String(item.name || resolveName(symbol)).trim().slice(0, 60),
      strategyType:
        item.strategyType === 'turnaround' || item.strategy_type === 'turnaround' ? 'turnaround' : 'momentum',
      targetEntryPrice:
        Number.isFinite(targetEntryPrice) && targetEntryPrice > 0 ? Number(targetEntryPrice.toFixed(2)) : 0,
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

export function readLocalUserStore(): UserStoreData {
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

export function writeLocalUserStore(data: UserStoreData) {
  try {
    fs.writeFileSync(USER_PORTFOLIO_STORE_FILE, JSON.stringify(data, null, 2), 'utf-8');
    fs.writeFileSync(PORTFOLIO_DISK_CACHE_FILE, JSON.stringify(data.portfolio, null, 2), 'utf-8');
  } catch (e) {
    console.error('[UserStore] Error writing .user_portfolio_store.json:', e);
  }
}

// -------------------------------------------------------------------------
// Market Briefing Cloud Storage (market_briefings)
// -------------------------------------------------------------------------
export async function saveMarketBriefingToSupabase(briefing: {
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

export async function getMarketBriefingFromSupabase(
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

// -------------------------------------------------------------------------
// Watchlist Briefing Disk Cache & Cloud Storage (watchlist_briefings)
// -------------------------------------------------------------------------
export const watchlistBriefingDiskCache: Record<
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

export function loadWatchlistBriefingDiskCache() {
  try {
    if (fs.existsSync(WATCHLIST_BRIEFING_CACHE_FILE)) {
      const raw = fs.readFileSync(WATCHLIST_BRIEFING_CACHE_FILE, 'utf-8');
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        Object.assign(watchlistBriefingDiskCache, parsed);
      }
    }
  } catch (e) {
    console.warn('Error reading watchlist briefing disk cache:', e);
  }
}
loadWatchlistBriefingDiskCache();

export function saveWatchlistBriefingDiskCache() {
  try {
    fs.writeFileSync(WATCHLIST_BRIEFING_CACHE_FILE, JSON.stringify(watchlistBriefingDiskCache, null, 2), 'utf-8');
  } catch (e) {
    console.warn('Error saving watchlist briefing disk cache:', e);
  }
}

export async function saveWatchlistBriefingToSupabaseAndCache(item: {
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

export async function getWatchlistBriefingFromSupabase(date: string): Promise<{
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

// -------------------------------------------------------------------------
// User Portfolio, Watch Radar & Trade History Storage
// -------------------------------------------------------------------------
export async function getUserData(): Promise<{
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
      const { data: tRes, error: tError } = await supabase
        .from('trade_history')
        .select('*')
        .order('exit_date', { ascending: false });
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

export async function saveWatchRadarList(items: any[]): Promise<WatchRadarItem[]> {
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

export async function saveUserPortfolio(portfolio: any[], initialCapital?: number) {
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

export const saveUserData = saveUserPortfolio;

export function formatTradePayload(trade: any) {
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

export function toBaseTradePayload(payload: ReturnType<typeof formatTradePayload>) {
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

export async function saveTradeRecord(trade: any) {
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
      console.warn(
        '[Supabase Warn] trade_history full upsert failed, testing column fallback:',
        tradeErr.message || tradeErr
      );
      const basePayload = toBaseTradePayload(tradePayload);
      const { error: fallbackErr } = await supabase.from('trade_history').upsert(basePayload);
      if (fallbackErr) {
        console.error('[Supabase Error] Base trade_history fallback also failed:', fallbackErr);
        throw fallbackErr;
      } else {
        console.log(
          `[Supabase] Successfully saved trade ${tradePayload.symbol} (${tradePayload.name}) to trade_history via 14-column fallback!`
        );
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

export const addTradeRecord = saveTradeRecord;

export async function syncTradeHistory(rawTrades: any[]): Promise<{
  success: boolean;
  count: number;
  message?: string;
  supabaseError?: string;
}> {
  if (!Array.isArray(rawTrades) || rawTrades.length === 0) {
    return { success: true, count: 0, message: 'No trades provided to sync' };
  }

  const current = readLocalUserStore();
  const tradeMap = new Map<string, any>();
  for (const t of current.tradeHistory) {
    if (t.id) tradeMap.set(t.id, t);
  }

  const formattedPayloads: ReturnType<typeof formatTradePayload>[] = [];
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
      console.warn(
        '[Supabase Warn] Bulk sync full schema failed, trying 14-column fallback:',
        bulkErr.message || bulkErr
      );
      const baseRows = formattedPayloads.map(toBaseTradePayload);
      const { error: fallbackErr } = await supabase.from('trade_history').upsert(baseRows);
      if (fallbackErr) {
        console.error('[Supabase Error] Bulk sync fallback error:', fallbackErr);
        return { success: false, count: current.tradeHistory.length, supabaseError: fallbackErr.message };
      } else {
        console.log(`[Supabase] Successfully bulk synced ${baseRows.length} trades via 14-column fallback!`);
      }
    } else {
      console.log(`[Supabase] Successfully bulk synced ${formattedPayloads.length} trades to trade_history!`);
    }
  }

  return { success: true, count: current.tradeHistory.length };
}

export async function deleteTradeRecord(id: string) {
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
