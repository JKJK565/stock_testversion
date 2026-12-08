import {
  MarketOverviewResponse,
  ScreenerResponse,
  TurnaroundScreenerResponse,
  MorningBriefingResponse,
  StockDetailResponse,
  WatchlistBriefingResponse,
  WatchRadarItem,
  OfficialDispositionInfo,
} from '../types/stock';

/**
 * Fetch Market Overview: TAIEX, TPEx, WTX& (Futures), US 4 indices, Morning Report
 * Backed by 15-second server cache
 */
export async function fetchMarketOverview(force = false): Promise<MarketOverviewResponse | null> {
  try {
    const res = await fetch(`/api/market${force ? '?force=true' : ''}`, {
      headers: { Accept: 'application/json' },
    });
    if (!res.ok) {
      console.warn(`Market API responded with status ${res.status}`);
      return null;
    }
    const data: MarketOverviewResponse = await res.json();
    return data;
  } catch (error) {
    console.error('Failed to fetch market overview:', error);
    return null;
  }
}

/**
 * Fetch or Generate Gemini AI-powered Deep Morning Briefing
 * @param generate If true, triggers generation. If false, only queries today's cached briefing.
 * @param force If true, forces regenerating and overwriting today's lock.
 */
export async function fetchMorningBriefing(generate = false, force = false): Promise<MorningBriefingResponse | null> {
  try {
    const query = force ? '?force=true' : generate ? '?generate=true' : '';
    const res = await fetch(`/api/market/morning-briefing${query}`, {
      headers: { Accept: 'application/json' },
    });
    if (!res.ok) {
      console.warn(`Morning briefing API responded with status ${res.status}`);
      return null;
    }
    const data: MorningBriefingResponse = await res.json();
    return data;
  } catch (error) {
    console.error('Failed to fetch morning briefing:', error);
    return null;
  }
}

/**
 * Fetch Momentum Swing Screener Data (30-min cache)
 */
export async function fetchScreenerData(force = false): Promise<ScreenerResponse | null> {
  try {
    const res = await fetch(`/api/screener${force ? '?force=true' : ''}`, {
      headers: { Accept: 'application/json' },
    });
    if (!res.ok) {
      console.warn(`Screener API responded with status ${res.status}`);
      return null;
    }
    const data: ScreenerResponse = await res.json();
    return data;
  } catch (error) {
    console.error('Failed to fetch screener data:', error);
    return null;
  }
}

/**
 * Trigger explicit reload for momentum screener with server-side 60s cooldown protection
 */
export async function refreshScreenerData(): Promise<{ success: boolean; data?: ScreenerResponse; message?: string }> {
  try {
    const res = await fetch('/api/screener/refresh', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
    });

    if (res.status === 429) {
      const err = await res.json();
      return { success: false, message: err.error || '請求過於頻繁，請稍候重試' };
    }

    if (!res.ok) {
      return { success: false, message: `伺服器回應錯誤 (狀態碼: ${res.status})` };
    }

    const data: ScreenerResponse = await res.json();
    return { success: true, data };
  } catch (error: any) {
    return { success: false, message: error?.message || '網路連線異常' };
  }
}

/**
 * Fetch Turnaround Value Screener Data (30-min cache)
 */
export async function fetchTurnaroundScreenerData(force = false): Promise<TurnaroundScreenerResponse | null> {
  try {
    const res = await fetch(`/api/screener/turnaround${force ? '?force=true' : ''}`, {
      headers: { Accept: 'application/json' },
    });
    if (!res.ok) {
      console.warn(`Turnaround Screener API responded with status ${res.status}`);
      return null;
    }
    const data: TurnaroundScreenerResponse = await res.json();
    return data;
  } catch (error) {
    console.error('Failed to fetch turnaround screener data:', error);
    return null;
  }
}

/**
 * Trigger explicit reload for turnaround screener
 */
export async function refreshTurnaroundScreenerData(): Promise<{
  success: boolean;
  data?: TurnaroundScreenerResponse;
  message?: string;
}> {
  try {
    const res = await fetch('/api/screener/turnaround/refresh', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
    });

    if (res.status === 429) {
      const err = await res.json();
      return { success: false, message: err.error || '請求過於頻繁，請稍候重試' };
    }

    if (!res.ok) {
      return { success: false, message: `伺服器回應錯誤 (狀態碼: ${res.status})` };
    }

    const data: TurnaroundScreenerResponse = await res.json();
    return { success: true, data };
  } catch (error: any) {
    return { success: false, message: error?.message || '網路連線異常' };
  }
}

/**
 * Batch Quote Item from /api/market/quotes
 */
export interface BatchQuoteItem {
  symbol: string;
  name: string;
  price: number;
  change: number;
  changePercent: number;
  prevClose: number;
  open?: number;
  volumeLots: number;
  updateTime: string;
  industryTheme?: string;
  isPriorityWhiteList?: boolean;
  officialDisposition?: OfficialDispositionInfo | null;
}

/**
 * Fetch real-time batch quotes for multiple stock symbols (e.g. watchlist)
 */
export async function fetchBatchQuotes(symbols: string[]): Promise<BatchQuoteItem[]> {
  if (!symbols || symbols.length === 0) return [];
  try {
    const res = await fetch(`/api/market/quotes?symbols=${encodeURIComponent(symbols.join(','))}`);
    if (!res.ok) return [];
    const data = await res.json();
    return Array.isArray(data?.quotes) ? data.quotes : [];
  } catch (e) {
    console.error('Failed to fetch batch quotes:', e);
    return [];
  }
}

/**
 * Fetch single stock historical price, chips, and major broker trading summary
 */
export async function fetchStockDetail(symbol: string): Promise<StockDetailResponse | null> {
  try {
    const res = await fetch(`/api/stocks/${encodeURIComponent(symbol)}`);
    if (!res.ok) return null;
    return await res.json();
  } catch (e) {
    console.error(`Failed to fetch stock detail for ${symbol}:`, e);
    return null;
  }
}

/**
 * Fetch or Generate Watchlist-specific Daily Quantitative Morning Briefing
 * @param generate If true, triggers generation. If false, only queries today's cached briefing.
 * @param force If true, forces regenerating and overwriting today's lock.
 */
export async function fetchWatchlistMorningBriefing(
  symbols: string[],
  generate = false,
  force = false
): Promise<WatchlistBriefingResponse | null> {
  if (!symbols || symbols.length === 0) return null;
  try {
    const query = force ? '?force=true' : generate ? '?generate=true' : '';
    const res = await fetch(`/api/watchlist/morning-briefing${query}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({ symbols }),
    });
    if (!res.ok) {
      console.warn(`Watchlist morning briefing responded with status ${res.status}`);
      return null;
    }
    const data: WatchlistBriefingResponse = await res.json();
    return data;
  } catch (err) {
    console.error('Failed to fetch watchlist morning briefing:', err);
    return null;
  }
}

/**
 * Fetch Watch Radar list (積極觀察清單)
 */
export async function fetchWatchRadarList(): Promise<WatchRadarItem[] | null> {
  try {
    const res = await fetch('/api/user/watch-radar', {
      headers: { Accept: 'application/json' },
    });
    if (!res.ok) return null;
    const data = await res.json();
    return Array.isArray(data?.watchRadarList) ? data.watchRadarList : [];
  } catch (err) {
    console.error('Failed to fetch watch radar list:', err);
    return null;
  }
}

/**
 * Persist Watch Radar list to server / Supabase
 */
export async function saveWatchRadarListToServer(watchRadarList: WatchRadarItem[]): Promise<boolean> {
  try {
    const res = await fetch('/api/user/watch-radar', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ watchRadarList }),
    });
    return res.ok;
  } catch (err) {
    console.warn('Failed to save watch radar list:', err);
    return false;
  }
}


