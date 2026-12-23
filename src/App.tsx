import { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import {
  MarketOverviewResponse,
  ScreenerResponse,
  ScreenerStockItem,
  TurnaroundScreenerResponse,
  TurnaroundStockItem,
  MorningBriefingResponse,
  PortfolioStockItem,
  TradeRecordItem,
  WatchlistAlertDetail,
  WatchlistBriefingResponse,
  WatchlistStockDiagnostic,
  BuyRatingBreakdown,
  StrategyAuditResponse,
  WatchRadarItem,
  MarketStructureResult,
  FuturesRadarResponse,
} from './types/stock';
import {
  fetchMarketOverview,
  fetchMorningBriefing,
  fetchScreenerData,
  refreshScreenerData,
  fetchTurnaroundScreenerData,
  refreshTurnaroundScreenerData,
  fetchBatchQuotes,
  fetchWatchlistMorningBriefing,
  saveWatchRadarListToServer,
  BatchQuoteItem,
} from './services/stockApi';
import { Navbar } from './components/Navbar';
import { WatchlistView } from './components/WatchlistView';
import { StockDetailModal } from './components/StockDetailModal';
import { StockStrategyAuditModal } from './components/StockStrategyAuditModal';
import {
  ShieldAlert,
  Sparkles,
  RefreshCw,
  Clock,
  Building2,
  ArrowUpRight,
  ArrowDownRight,
  Target,
  Briefcase,
  Plus,
  Trash2,
  AlertTriangle,
  Activity,
  SunMedium,
  Check,
  SlidersHorizontal,
  Flame,
  Layers,
  Compass,
  Cpu,
  Globe2,
  ChevronDown,
  ChevronUp,
  Zap,
  Ban,
  ShieldCheck,
  X,
  Eye,
} from 'lucide-react';

const formatPriceCompact = (v?: number) =>
  v !== undefined && !isNaN(v) ? Number(v.toFixed(2)).toString() : '—';

const renderMarketStructureTags = (ms?: MarketStructureResult | null) => {
  if (!ms) return null;
  const stateCls =
    ms.state === 'UPTREND'
      ? 'bg-emerald-500/15 border-emerald-500/40 text-emerald-300'
      : ms.state === 'REVERSAL'
      ? 'bg-amber-500/15 border-amber-500/40 text-amber-300'
      : ms.state === 'BREAKDOWN' || ms.state === 'DOWNTREND'
      ? 'bg-rose-500/20 border-rose-500/50 text-rose-300'
      : 'bg-slate-800 border-slate-700 text-slate-300';
  const weeklyCls =
    ms.weeklyStatus === 'BROKEN_OUT'
      ? 'bg-rose-500/15 border-rose-500/40 text-rose-300'
      : ms.weeklyStatus === 'NEAR_HIGH'
      ? 'bg-cyan-500/15 border-cyan-500/40 text-cyan-300'
      : 'bg-slate-800/80 border-rose-500/30 text-rose-300/90';
  const tooltip = [
    ms.stateLabel,
    ms.structureSupport !== null ? `結構防守 L2: $${ms.structureSupport}` : null,
    ms.prevWeekHigh !== null && ms.distToPrevWeekHighPct !== null
      ? `上週高點: $${ms.prevWeekHigh} (距 ${ms.distToPrevWeekHighPct >= 0 ? '+' : ''}${ms.distToPrevWeekHighPct}%)`
      : null,
  ]
    .filter(Boolean)
    .join('｜');

  return (
    <div className="flex flex-wrap items-center gap-1.5" title={tooltip}>
      <span className={`px-2 py-0.5 rounded-lg border text-[10px] font-bold ${stateCls}`}>
        {ms.shortTag}
      </span>
      {ms.weeklyShortTag && (
        <span className={`px-2 py-0.5 rounded-lg border text-[10px] font-bold ${weeklyCls}`}>
          {ms.weeklyShortTag}
          {ms.distToPrevWeekHighPct !== null
            ? ` (${ms.distToPrevWeekHighPct >= 0 ? '+' : ''}${ms.distToPrevWeekHighPct}%)`
            : ''}
        </span>
      )}
    </div>
  );
};

interface PendingPortfolioDraft {
  symbol: string;
  name: string;
  currentPrice: number;
  suggestedEntryPrice: number;
  stopLossPrice: number;
  targetPrice: number;
  strategyType: 'momentum' | 'turnaround';
  defaultNotes: string;
  ma5?: number;
  ma10?: number;
  ma20?: number;
  trustNetBuyDays?: number;
  trustNetBuyLots?: number;
  change?: number;
  changePercent?: number;
  updateTime?: string;
  score?: number | null;
  bias20ma?: number | null;
}

// 核心供應鏈白名單代號字典（確保產業快篩 100% 精準命中）
const AI_HARDWARE_SYMBOLS = new Set([
  '2382', '3231', '2317', '2356', '2376', '2377', '6669', '3017', '3324', '3653',
  '2421', '3483', '6230', '8210', '3013', '2059', '2308', '2301', '6205', '2368',
  '6274', '2383', '3665', '3706', '4938'
]);

const COWOS_EQUIPMENT_SYMBOLS = new Set([
  '3131', '3583', '6187', '6640', '2467', '3413', '8027', '3037', '8046', '3189',
  '3711', '2449', '6257', '6278', '6510', '6223', '6515', '3680', '5434', '6196', '6691'
]);

const MEMORY_EXCLUDE_SYMBOLS = new Set([
  '3260', '2408', '2344', '2337', '8299', '4967', '3006', '5351'
]);

const CPO_PHOTONICS_SYMBOLS = new Set([
  '3450', '4977', '3163', '4979', '6442', '3363', '3081', '3234', '4908', '6451',
  '3105', '2455', '4906', '2345', '3596', '5388', '6285'
]);

const POWER_GRID_SYMBOLS = new Set([
  '1519', '1513', '1503', '1514', '1504', '1609', '1605', '1608', '1612', '3708',
  '6806', '6869', '6873', '9958'
]);

/**
 * 輕量優雅的 Markdown 渲染組件 (支援標題、重點、粗體、清單、分隔線)
 */
function MarkdownRenderer({ content }: { content: string }) {
  const sections = useMemo(() => {
    return content.split('\n');
  }, [content]);

  return (
    <div className="space-y-2 text-slate-200 text-sm leading-relaxed">
      {sections.map((line, idx) => {
        const trimmed = line.trim();
        if (!trimmed) {
          return <div key={idx} className="h-1.5" />;
        }

        // H1 Title
        if (trimmed.startsWith('# ')) {
          return (
            <h2
              key={idx}
              className="text-xl font-black text-white pt-2 pb-1 border-b border-slate-800 flex items-center gap-2"
            >
              <Sparkles className="w-5 h-5 text-amber-400 flex-shrink-0" />
              <span>{trimmed.replace(/^#\s+/, '')}</span>
            </h2>
          );
        }

        // H3 Subheaders (A. B. C. D. E.)
        if (trimmed.startsWith('### ')) {
          return (
            <div key={idx} className="pt-3 pb-1">
              <h3 className="text-base font-bold text-rose-400 flex items-center gap-2">
                <span className="w-2 h-2 rounded-full bg-rose-500" />
                <span>{trimmed.replace(/^###\s+/, '')}</span>
              </h3>
            </div>
          );
        }

        // Horizontal line
        if (trimmed === '---') {
          return <hr key={idx} className="border-slate-800/80 my-3" />;
        }

        // Unordered list
        if (trimmed.startsWith('- ') || trimmed.startsWith('* ')) {
          const listText = trimmed.replace(/^[-*]\s+/, '');
          return (
            <div key={idx} className="flex items-start gap-2.5 ml-2 py-0.5">
              <span className="w-1.5 h-1.5 rounded-full bg-amber-400 mt-2 flex-shrink-0" />
              <div
                className="text-slate-300 text-xs sm:text-sm"
                dangerouslySetInnerHTML={{
                  __html: listText
                    .replace(/\*\*(.*?)\*\*/g, '<strong class="text-white font-bold">$1</strong>')
                    .replace(/\*(.*?)\*/g, '<em class="text-amber-300">$1</em>'),
                }}
              />
            </div>
          );
        }

        // Regular paragraph with bold support
        return (
          <p
            key={idx}
            className="text-slate-300 text-xs sm:text-sm leading-relaxed"
            dangerouslySetInnerHTML={{
              __html: trimmed
                .replace(/\*\*(.*?)\*\*/g, '<strong class="text-white font-bold">$1</strong>')
                .replace(/\*(.*?)\*/g, '<em class="text-amber-300">$1</em>'),
            }}
          />
        );
      })}
    </div>
  );
}

/**
 * 🎯 客觀量化買入評分徽章組件 (0 ~ 100分，含四維度拆解提示)
 */
function renderBuyRatingBadge(score: number = 70, stars: string = '⭐', breakdown?: BuyRatingBreakdown) {
  let containerClass = 'border-slate-800 bg-slate-950/80 text-slate-300';
  let badgeGlow = '';
  if (score >= 90) {
    containerClass = 'bg-gradient-to-r from-purple-950/60 via-amber-950/40 to-slate-950 border-amber-500/60 text-amber-200 ring-1 ring-amber-500/30 shadow-md shadow-amber-500/10';
    badgeGlow = 'animate-pulse text-amber-300';
  } else if (score >= 80) {
    containerClass = 'bg-gradient-to-r from-emerald-950/60 to-slate-950 border-emerald-500/60 text-emerald-300 ring-1 ring-emerald-500/30 shadow-sm';
  } else if (score >= 70) {
    containerClass = 'bg-gradient-to-r from-amber-950/50 to-slate-950 border-amber-500/50 text-amber-300 ring-1 ring-amber-500/20';
  }

  return (
    <div className={`px-3.5 py-2.5 rounded-2xl border flex flex-col w-full transition-all ${containerClass}`}>
      <div className="flex items-center justify-between text-xs font-black whitespace-nowrap w-full">
        <span className="flex items-center gap-1.5">
          <span>🎯 買入評分</span>
          <strong className="text-sm font-black text-white">{score}</strong>
          <span>分</span>
        </span>
        <span className={`text-xs tracking-tight ${badgeGlow}`}>{stars}</span>
      </div>
      {breakdown && (
        <div className="text-[11px] text-slate-400 font-mono mt-1.5 pt-1.5 border-t border-slate-800/80 flex items-center justify-between gap-1 w-full overflow-x-auto whitespace-nowrap">
          <span>籌碼 <strong className="text-slate-200 font-bold">{breakdown.chip}</strong>/35</span>
          <span className="text-slate-600">｜</span>
          <span>技術 <strong className="text-slate-200 font-bold">{breakdown.tech}</strong>/30</span>
          <span className="text-slate-600">｜</span>
          <span>安全 <strong className="text-slate-200 font-bold">{breakdown.safety}</strong>/20</span>
          <span className="text-slate-600">｜</span>
          <span>動能 <strong className="text-slate-200 font-bold">{breakdown.momentum}</strong>/15</span>
        </div>
      )}
    </div>
  );
}

export default function App() {
  // Navigation tabs between the three core modules
  const [activeModule, setActiveModule] = useState<'market' | 'screener' | 'watchlist'>('market');

  // Screener Strategy Mode: 強勢動能突破 vs 低基期價值轉型 vs 積極觀察中
  const [strategyMode, setStrategyMode] = useState<'momentum' | 'turnaround' | 'watch_radar'>('momentum');

  // Screener sub-view filter
  const [screenerTab, setScreenerTab] = useState<'matched' | 'all' | 'portfolio'>('matched');
  const [searchQuery, setSearchQuery] = useState('');

  // 優先聚焦產業白名單篩選器
  const [selectedIndustryFilter, setSelectedIndustryFilter] = useState<
    'all' | 'ai' | 'cowos' | 'cpo' | 'power' | 'turnaround'
  >('all');
  // v4.0.0 今日資金熱度 Top 3 族群快速篩選
  const [selectedHotSector, setSelectedHotSector] = useState<string | null>(null);

  // 選股卡片展開折疊狀態（預設全數收合，維持精簡一屏檢視）
  const [expandedCardSymbols, setExpandedCardSymbols] = useState<Record<string, boolean>>({});
  // v5.0.0 空頭盤視覺硬煞車：預設折疊選股清單以防逆勢接刀
  const [allowExpandInBearMarket, setAllowExpandInBearMarket] = useState(false);

  // Data states
  const [marketData, setMarketData] = useState<MarketOverviewResponse | null>(null);
  const [futuresRadar, setFuturesRadar] = useState<FuturesRadarResponse | null>(null);
  const [isFuturesRadarLoading, setIsFuturesRadarLoading] = useState<boolean>(true);
  const [isFuturesNotifyTesting, setIsFuturesNotifyTesting] = useState<boolean>(false);
  const [futuresNotifyFeedback, setFuturesNotifyFeedback] = useState<{
    type: 'success' | 'info' | 'error';
    text: string;
  } | null>(null);
  const [morningBriefing, setMorningBriefing] = useState<MorningBriefingResponse | null>(null);
  const [watchlistBriefing, setWatchlistBriefing] = useState<WatchlistBriefingResponse | null>(null);
  const [screenerData, setScreenerData] = useState<ScreenerResponse | null>(null);
  const [turnaroundData, setTurnaroundData] = useState<TurnaroundScreenerResponse | null>(null);
  const [watchlistDiagnostics, setWatchlistDiagnostics] = useState<Record<string, WatchlistStockDiagnostic>>({});

  // Loading states
  const [isMarketLoading, setIsMarketLoading] = useState(true);
  const [isMarketRefreshing, setIsMarketRefreshing] = useState(false);
  const [isBriefingLoading, setIsBriefingLoading] = useState(true);
  const [isBriefingGenerating, setIsBriefingGenerating] = useState(false);
  const [isWatchlistBriefingLoading, setIsWatchlistBriefingLoading] = useState(false);
  const [isWatchlistBriefingGenerating, setIsWatchlistBriefingGenerating] = useState(false);
  const [isScreenerLoading, setIsScreenerLoading] = useState(true);
  const [isTurnaroundLoading, setIsTurnaroundLoading] = useState(true);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  // Markdown Briefing Expansion state
  const [isBriefingExpanded, setIsBriefingExpanded] = useState(true);
  // 價值轉型觀察池預設收合狀態
  const [isWatchPoolExpanded, setIsWatchPoolExpanded] = useState(false);

  // Stock Detail Modal state (主力分點籌碼與個股詳情)
  const [selectedStockSymbol, setSelectedStockSymbol] = useState<string | null>(null);
  const [isStockDetailOpen, setIsStockDetailOpen] = useState(false);

  // Watchlist real-time quotes state (證交所 MIS 即時撮合報價快取)
  const [watchlistQuotes, setWatchlistQuotes] = useState<Record<string, BatchQuoteItem>>({});
  const [isRefreshingWatchlistQuotes, setIsRefreshingWatchlistQuotes] = useState(false);
  const [lastWatchlistQuotesUpdatedAt, setLastWatchlistQuotesUpdatedAt] = useState<string>('');

  const handleOpenStockDetail = (symbol: string) => {
    setSelectedStockSymbol(symbol);
    setIsStockDetailOpen(true);
  };

  const handleCloseStockDetail = () => {
    setIsStockDetailOpen(false);
    setSelectedStockSymbol(null);
  };

  // Stock Strategy Audit Modal state (個股量化策略健檢)
  const [auditSymbol, setAuditSymbol] = useState<string | null>(null);
  const [isAuditModalOpen, setIsAuditModalOpen] = useState(false);

  const handleOpenStrategyAudit = (symbol?: string) => {
    setAuditSymbol(typeof symbol === 'string' && symbol.trim().length > 0 ? symbol.trim() : null);
    setIsAuditModalOpen(true);
  };

  const handleCloseStrategyAudit = () => {
    setIsAuditModalOpen(false);
    setAuditSymbol(null);
  };

  // 操盤手資金管理：初始本金 (預設 1,000,000 TWD)
  const [initialCapital, setInitialCapital] = useState<number>(() => {
    try {
      const saved = localStorage.getItem('tw_swing_initial_capital');
      if (saved) {
        const val = Number(saved);
        if (!isNaN(val) && val > 0) return val;
      }
    } catch {}
    return 1000000;
  });

  // Portfolio stored in localStorage
  const [portfolio, setPortfolio] = useState<PortfolioStockItem[]>(() => {
    try {
      const saved = localStorage.getItem('tw_swing_portfolio');
      if (saved) return JSON.parse(saved);
    } catch (e) {
      console.error('Failed to load portfolio from localStorage:', e);
    }
    return [];
  });

  // 「建立自選持股確認」開倉小視窗狀態
  const [pendingAddDraft, setPendingAddDraft] = useState<PendingPortfolioDraft | null>(null);
  const [addDialogEntryPrice, setAddDialogEntryPrice] = useState<number>(0);
  const [addDialogLots, setAddDialogLots] = useState<number>(1);
  const [addDialogFeeDiscount, setAddDialogFeeDiscount] = useState<number>(60);
  const [addDialogStopLoss, setAddDialogStopLoss] = useState<number>(0);
  const [addDialogTargetPrice, setAddDialogTargetPrice] = useState<number>(0);
  const [addDialogNotes, setAddDialogNotes] = useState<string>('');

  // v3.8.0：積極觀察清單 (尚未買進、專盯進場訊號)
  const [watchRadarList, setWatchRadarList] = useState<WatchRadarItem[]>(() => {
    try {
      const saved = localStorage.getItem('tw_swing_watch_radar');
      if (saved) {
        const parsed = JSON.parse(saved);
        if (Array.isArray(parsed)) return parsed;
      }
    } catch {}
    return [];
  });
  const [watchRadarQuotes, setWatchRadarQuotes] = useState<Record<string, BatchQuoteItem>>({});
  const [isRefreshingWatchRadar, setIsRefreshingWatchRadar] = useState(false);

  // 操盤手已平倉歷史戰績交易日記 (Trade Diary)
  const [tradeHistory, setTradeHistory] = useState<TradeRecordItem[]>(() => {
    try {
      const saved = localStorage.getItem('tw_swing_trade_history');
      if (saved) return JSON.parse(saved);
    } catch (e) {
      console.error('Failed to load tradeHistory from localStorage:', e);
    }
    return [];
  });

  // Supabase / 本機資料庫同步狀態
  const [syncStatus, setSyncStatus] = useState<{
    connected: boolean;
    provider: 'supabase' | 'local_store';
    message: string;
  }>({
    connected: false,
    provider: 'local_store',
    message: '本機資料持久化中',
  });

  const hasInitialSyncedRef = useRef(false);

  const syncUserPortfolioToServer = useCallback(
    async (currentPortfolio: PortfolioStockItem[], cap?: number) => {
      try {
        await fetch('/api/user/portfolio', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ portfolio: currentPortfolio, initialCapital: cap }),
        });
      } catch (e) {
        console.warn('Failed to sync user portfolio to server:', e);
      }
    },
    []
  );

  const syncTradesToServer = useCallback(async (trades: TradeRecordItem[]) => {
    if (!trades || trades.length === 0) return;
    try {
      const res = await fetch('/api/user/trades/sync', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ trades }),
      });
      if (res.ok) {
        console.log(`[App] Synced ${trades.length} trades to cloud database`);
      }
    } catch (e) {
      console.warn('Failed to sync trades to server:', e);
    }
  }, []);

  // 7. Supabase 雲端資料庫串接與資料持久化同步 (Auto-Sync on Load)
  useEffect(() => {
    let isMounted = true;
    const syncCloudUserData = async () => {
      try {
        const res = await fetch('/api/user/portfolio');
        if (res.ok) {
          const serverData = await res.json();
          if (isMounted) {
            // 1. Initial Capital
            if (typeof serverData.initialCapital === 'number' && serverData.initialCapital > 0) {
              setInitialCapital(serverData.initialCapital);
              localStorage.setItem('tw_swing_initial_capital', String(serverData.initialCapital));
            }

            // 2. Portfolio: 雙向同步
            let localItems: PortfolioStockItem[] = [];
            try {
              const saved = localStorage.getItem('tw_swing_portfolio');
              if (saved) localItems = JSON.parse(saved);
            } catch {}

            if (Array.isArray(serverData.portfolio) && serverData.portfolio.length > 0) {
              setPortfolio(serverData.portfolio);
              localStorage.setItem('tw_swing_portfolio', JSON.stringify(serverData.portfolio));
            } else if (localItems.length > 0) {
              // 伺服器/Supabase 為空但本機有，自動補上傳寫入 Supabase
              setPortfolio(localItems);
              syncUserPortfolioToServer(localItems, serverData.initialCapital || initialCapital);
            }

            // 2-1. Watch Radar List: 雙向同步
            let localRadar: WatchRadarItem[] = [];
            try {
              const savedRadar = localStorage.getItem('tw_swing_watch_radar');
              if (savedRadar) localRadar = JSON.parse(savedRadar);
            } catch {}

            if (Array.isArray(serverData.watchRadarList) && serverData.watchRadarList.length > 0) {
              setWatchRadarList(serverData.watchRadarList);
              localStorage.setItem('tw_swing_watch_radar', JSON.stringify(serverData.watchRadarList));
            } else if (localRadar.length > 0) {
              setWatchRadarList(localRadar);
              saveWatchRadarListToServer(localRadar);
            }

            // 3. Trade History: 雙向同步 (解決本機已有平倉戰績但 Supabase 仍是空的問題)
            let localTrades: TradeRecordItem[] = [];
            try {
              const savedTrades = localStorage.getItem('tw_swing_trade_history');
              if (savedTrades) localTrades = JSON.parse(savedTrades);
            } catch {}

            if (Array.isArray(serverData.tradeHistory) && serverData.tradeHistory.length > 0) {
              // 伺服器已有平倉紀錄，若本機有尚未上傳的紀錄進行合併補齊
              const serverIds = new Set(serverData.tradeHistory.map((t: any) => t.id));
              const missingOnServer = localTrades.filter((lt) => !serverIds.has(lt.id));
              if (missingOnServer.length > 0) {
                const merged = [...serverData.tradeHistory, ...missingOnServer];
                setTradeHistory(merged);
                localStorage.setItem('tw_swing_trade_history', JSON.stringify(merged));
                syncTradesToServer(merged);
              } else {
                setTradeHistory(serverData.tradeHistory);
                localStorage.setItem('tw_swing_trade_history', JSON.stringify(serverData.tradeHistory));
              }
            } else if (localTrades.length > 0) {
              // 伺服器/Supabase 為空但本機已有紀錄（如圖中的智易與台積電），立即批次上傳寫入 Supabase！
              setTradeHistory(localTrades);
              syncTradesToServer(localTrades);
            }

            if (serverData.syncStatus) {
              setSyncStatus(serverData.syncStatus);
            }
            hasInitialSyncedRef.current = true;
          }
          return;
        }
      } catch (err) {
        console.warn('User portfolio initial sync error:', err);
      }
    };
    syncCloudUserData();
    return () => {
      isMounted = false;
    };
  }, [syncUserPortfolioToServer, syncTradesToServer, initialCapital]);

  // 修改初始本金
  const handleUpdateInitialCapital = useCallback(
    (newCap: number) => {
      setInitialCapital(newCap);
      try {
        localStorage.setItem('tw_swing_initial_capital', String(newCap));
      } catch {}
      syncUserPortfolioToServer(portfolio, newCap);
    },
    [portfolio, syncUserPortfolioToServer]
  );

  // 🎯 停利平倉 / 🛑 停損平倉：自動計算已實現損益、持有天數，移入交易日記並即時呼叫 Supabase 持久化
  const handleClosePosition = useCallback(
    async (tradeData: Omit<TradeRecordItem, 'id'>, removePortfolioId: string) => {
      // 取得該檔持股原本資料，確保平倉歸檔時完整保留 [實測|...] 標籤
      const targetStock = portfolio.find((p) => p.id === removePortfolioId);
      const tagMatch = targetStock?.notes?.match(/\[實測\|[^\]]+\]/);
      const baseCloseNotes = (tradeData.notes || '').trim();
      const preservedNotes =
        tagMatch && !baseCloseNotes.includes('[實測|')
          ? baseCloseNotes
            ? `${baseCloseNotes} ${tagMatch[0]}`
            : tagMatch[0]
          : baseCloseNotes;

      const tradeItem: TradeRecordItem = {
        ...tradeData,
        notes: preservedNotes,
        id: `trade_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`,
      };

      setTradeHistory((prev) => {
        const updated = [tradeItem, ...prev];
        try {
          localStorage.setItem('tw_swing_trade_history', JSON.stringify(updated));
        } catch {}
        return updated;
      });

      let nextPortfolio: PortfolioStockItem[];

      if (targetStock && targetStock.sharesLots > tradeData.sharesLots) {
        // 情況 A（部分平倉 / 分批賣出）：保留該檔股票在 portfolio 中，張數扣減為剩餘張數，並於 notes 附加平倉紀錄
        const remainingLots = Number((targetStock.sharesLots - tradeData.sharesLots).toFixed(2));
        const closeLog = `[分批平倉 ${tradeData.exitDate}: -${tradeData.sharesLots}張 @$${tradeData.exitPrice}]`;
        const updatedNotes = targetStock.notes ? `${targetStock.notes} ${closeLog}` : closeLog;

        nextPortfolio = portfolio.map((p) =>
          p.id === removePortfolioId
            ? { ...p, sharesLots: remainingLots, notes: updatedNotes }
            : p
        );
      } else {
        // 情況 B（全數平倉）：item.sharesLots <= tradeData.sharesLots，從持股中移除
        nextPortfolio = portfolio.filter((p) => p.id !== removePortfolioId);
      }

      setPortfolio(nextPortfolio);
      try {
        localStorage.setItem('tw_swing_portfolio', JSON.stringify(nextPortfolio));
      } catch {}

      try {
        const res = await fetch('/api/user/trades', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(tradeItem),
        });
        if (!res.ok) {
          console.warn('[App] Failed to save trade via /api/user/trades, retrying with syncTradesToServer');
          syncTradesToServer([tradeItem]);
        }
        syncUserPortfolioToServer(nextPortfolio, initialCapital);
      } catch (e) {
        console.warn('Failed to record closed trade to server, fallback to bulk sync:', e);
        syncTradesToServer([tradeItem]);
      }
    },
    [portfolio, initialCapital, syncUserPortfolioToServer, syncTradesToServer]
  );

  // 刪除單筆歷史平倉紀錄
  const handleDeleteTradeRecord = useCallback(async (id: string) => {
    setTradeHistory((prev) => {
      const updated = prev.filter((t) => t.id !== id);
      try {
        localStorage.setItem('tw_swing_trade_history', JSON.stringify(updated));
      } catch {}
      return updated;
    });

    try {
      await fetch(`/api/user/trades/${id}`, { method: 'DELETE' });
    } catch (e) {
      console.warn('Failed to delete trade record from server:', e);
    }
  }, []);

  // 備份匯出 (JSON 下載)
  const handleExportBackup = useCallback(() => {
    const backupData = {
      version: '5.7.0',
      exportedAt: new Date().toISOString(),
      initialCapital,
      portfolio,
      tradeHistory,
    };
    const blob = new Blob([JSON.stringify(backupData, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `台股量化波段雷達_交易紀錄備份_${new Date().toISOString().split('T')[0]}.json`;
    a.click();
    URL.revokeObjectURL(url);
  }, [initialCapital, portfolio, tradeHistory]);

  // 備份匯入還原
  const handleImportBackup = useCallback(
    async (file: File) => {
      try {
        const text = await file.text();
        const json = JSON.parse(text);
        let cap = initialCapital;
        if (typeof json.initialCapital === 'number' && json.initialCapital > 0) {
          cap = json.initialCapital;
          setInitialCapital(cap);
          localStorage.setItem('tw_swing_initial_capital', String(cap));
        }
        let port = portfolio;
        if (Array.isArray(json.portfolio)) {
          port = json.portfolio;
          setPortfolio(port);
          localStorage.setItem('tw_swing_portfolio', JSON.stringify(port));
        }
        if (Array.isArray(json.tradeHistory)) {
          setTradeHistory(json.tradeHistory);
          localStorage.setItem('tw_swing_trade_history', JSON.stringify(json.tradeHistory));
          syncTradesToServer(json.tradeHistory);
        }
        syncUserPortfolioToServer(port, cap);
        alert('🎉 交易紀錄備份還原成功！已自動同步至雲端與本機。');
      } catch (e) {
        alert('匯入備份失敗，請確認檔案是否為正確的 JSON 格式。');
      }
    },
    [portfolio, initialCapital, syncUserPortfolioToServer, syncTradesToServer]
  );

  // Save portfolio to localStorage only (Supabase sync decoupled from quote refresh)
  useEffect(() => {
    try {
      localStorage.setItem('tw_swing_portfolio', JSON.stringify(portfolio));
    } catch (e) {
      console.error('Failed to save portfolio to localStorage:', e);
    }
  }, [portfolio]);

  // Load Market Data (cached 15s on server)
  const loadMarket = useCallback(async (force = false) => {
    if (force) setIsMarketRefreshing(true);
    else setIsMarketLoading(true);

    try {
      const data = await fetchMarketOverview(force);
      if (data) {
        setMarketData(data);
      }
    } catch (e: any) {
      console.error('Error loading market:', e);
    } finally {
      setIsMarketLoading(false);
      setIsMarketRefreshing(false);
    }
  }, []);

  // v5.7.0 載入微台指（TMF）關鍵價位與順勢作戰雷達快照
  const loadFuturesRadar = useCallback(async (force = false) => {
    setIsFuturesRadarLoading(true);
    try {
      const res = await fetch(`/api/futures/radar${force ? '?force=true' : ''}`);
      if (res.ok) {
        const data: FuturesRadarResponse = await res.json();
        setFuturesRadar(data);
      }
    } catch (e: any) {
      console.error('Error loading futures radar:', e);
    } finally {
      setIsFuturesRadarLoading(false);
    }
  }, []);

  const handleTestFuturesNotify = useCallback(async () => {
    if (isFuturesNotifyTesting) return;
    setIsFuturesNotifyTesting(true);
    setFuturesNotifyFeedback(null);
    try {
      const res = await fetch('/api/futures/radar/notify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ force: true }),
      });
      const json = await res.json().catch(() => null);
      if (res.ok && json?.ok) {
        if (json.pushed) {
          setFuturesNotifyFeedback({
            type: 'success',
            text: `✅ 已成功推播微台指作戰卡至 Telegram（${json.dailyDirectionLabel || '完成'}）`,
          });
        } else {
          setFuturesNotifyFeedback({
            type: 'info',
            text: `ℹ️ 檢查完成（未發送推播：${json.skippedReason || '目前無符合價位或未設定推播憑證'}）`,
          });
        }
        loadFuturesRadar(true);
      } else {
        setFuturesNotifyFeedback({
          type: 'error',
          text: `❌ 測試推播失敗：${json?.error || `HTTP ${res.status}`}`,
        });
      }
    } catch (e: any) {
      setFuturesNotifyFeedback({
        type: 'error',
        text: `❌ 網路連線失敗：${e?.message || '請稍後再試'}`,
      });
    } finally {
      setIsFuturesNotifyTesting(false);
    }
  }, [isFuturesNotifyTesting, loadFuturesRadar]);

  const handleRefreshMarket = () => {
    loadMarket(true);
    loadFuturesRadar(true);
  };

  // Load or Generate Gemini 2.5 Pro Morning Briefing
  const loadBriefing = useCallback(async (generate = false, force = false) => {
    if (generate || force) setIsBriefingGenerating(true);
    else setIsBriefingLoading(true);

    try {
      const data = await fetchMorningBriefing(generate, force);
      if (data) {
        setMorningBriefing(data);
      }
    } catch (e: any) {
      console.error('Error loading briefing:', e);
    } finally {
      setIsBriefingLoading(false);
      setIsBriefingGenerating(false);
    }
  }, []);

  // Load Momentum Screener Data (cached 30m on server)
  const loadScreener = useCallback(async (force = false) => {
    try {
      const data = await fetchScreenerData(force);
      if (data) {
        setScreenerData(data);
      }
    } catch (e: any) {
      console.error('Error loading screener:', e);
    } finally {
      setIsScreenerLoading(false);
    }
  }, []);

  // Load Turnaround Value Screener Data (cached 30m on server)
  const loadTurnaround = useCallback(async (force = false) => {
    try {
      const data = await fetchTurnaroundScreenerData(force);
      if (data) {
        setTurnaroundData(data);
      }
    } catch (e: any) {
      console.error('Error loading turnaround screener:', e);
    } finally {
      setIsTurnaroundLoading(false);
    }
  }, []);

  // 避免 15 秒輪詢報價更新時因 portfolio 陣列參照改變而反覆重新觸發/中斷戰報
  const portfolioSymbolsKey = useMemo(() => {
    return Array.from(new Set(portfolio.map((p) => p.symbol))).sort().join(',');
  }, [portfolio]);
  const isGeneratingWatchlistRef = useRef(false);

  // 載入自選持股每日量化晨會戰報與深層防洗盤籌碼診斷 (支援 21:30 定稿與手動刷新)
  const loadWatchlistBriefing = useCallback(async (generate = false, force = false) => {
    if (!portfolioSymbolsKey) {
      setWatchlistBriefing(null);
      return;
    }
    // 若當前正在進行 Gemini 深度生成，嚴禁被背景自動檢查 (generate = false) 覆蓋或中斷
    if (!generate && !force && isGeneratingWatchlistRef.current) {
      return;
    }

    const symbols = portfolioSymbolsKey.split(',').filter(Boolean);
    if (symbols.length === 0) {
      setWatchlistBriefing(null);
      return;
    }

    if (generate || force) {
      isGeneratingWatchlistRef.current = true;
      setIsWatchlistBriefingGenerating(true);
    } else {
      setIsWatchlistBriefingLoading(true);
    }

    const shouldForce = force || generate;
    try {
      const res = await fetchWatchlistMorningBriefing(symbols, generate, shouldForce);
      if (res) {
        // 若背景查詢完成時已有正在生成中的戰報，避免覆蓋生成中狀態
        if (!generate && !force && isGeneratingWatchlistRef.current) {
          return;
        }
        setWatchlistBriefing(res);
        if (res.diagnostics) {
          setWatchlistDiagnostics((prev) => ({ ...prev, ...res.diagnostics }));
        }
      }
    } catch (e) {
      console.error('Failed to load watchlist morning briefing:', e);
    } finally {
      if (generate || force) {
        isGeneratingWatchlistRef.current = false;
        setIsWatchlistBriefingGenerating(false);
      } else {
        setIsWatchlistBriefingLoading(false);
      }
    }
  }, [portfolioSymbolsKey]);

  // Initial load once on mount
  useEffect(() => {
    loadMarket();
    loadFuturesRadar();
    loadBriefing();
    loadScreener();
    loadTurnaround();
  }, [loadMarket, loadFuturesRadar, loadBriefing, loadScreener, loadTurnaround]);

  // 當自選股代碼變更時，自動檢查並獲取今日晨會戰報狀態與診斷
  useEffect(() => {
    if (portfolioSymbolsKey) {
      loadWatchlistBriefing(false);
    }
  }, [portfolioSymbolsKey, loadWatchlistBriefing]);

  // v3.8.0：刷新積極觀察清單即時報價
  const refreshWatchRadarQuotes = useCallback(async () => {
    if (watchRadarList.length === 0) return;
    setIsRefreshingWatchRadar(true);
    try {
      const symbols = watchRadarList.map((w) => w.symbol);
      const quotes = await fetchBatchQuotes(symbols);
      if (quotes.length > 0) {
        const nextMap: Record<string, BatchQuoteItem> = {};
        for (const q of quotes) {
          nextMap[q.symbol] = q;
        }
        setWatchRadarQuotes((prev) => ({ ...prev, ...nextMap }));
      }
    } catch (e) {
      console.error('Failed to refresh watch radar quotes:', e);
    } finally {
      setIsRefreshingWatchRadar(false);
    }
  }, [watchRadarList]);

  useEffect(() => {
    if (activeModule !== 'screener' || strategyMode !== 'watch_radar' || watchRadarList.length === 0) {
      return;
    }
    refreshWatchRadarQuotes();
    const timer = setInterval(refreshWatchRadarQuotes, 30000);
    return () => clearInterval(timer);
  }, [activeModule, strategyMode, watchRadarList.length, refreshWatchRadarQuotes]);

  // Force Refresh Screener Handler (v5.6.0：同步更新強勢動能、低基期轉型與積極觀察三頁籤資料與更新時間)
  const handleForceRefresh = async () => {
    if (isRefreshing) return;
    setIsRefreshing(true);
    setErrorMessage(null);

    try {
      const [momentumRes, turnaroundRes] = await Promise.allSettled([
        refreshScreenerData(),
        refreshTurnaroundScreenerData(),
        refreshWatchRadarQuotes(),
      ]);

      const errors: string[] = [];

      if (momentumRes.status === 'fulfilled') {
        if (momentumRes.value.success && momentumRes.value.data) {
          setScreenerData(momentumRes.value.data);
        } else {
          errors.push(momentumRes.value.message || '強勢動能選股更新失敗');
        }
      } else {
        errors.push('強勢動能選股更新異常');
      }

      if (turnaroundRes.status === 'fulfilled') {
        if (turnaroundRes.value.success && turnaroundRes.value.data) {
          setTurnaroundData(turnaroundRes.value.data);
        } else {
          errors.push(turnaroundRes.value.message || '低基期轉型選股更新失敗');
        }
      } else {
        errors.push('低基期轉型選股更新異常');
      }

      if (errors.length > 0) {
        setErrorMessage(errors.join('；'));
        setTimeout(() => setErrorMessage(null), 6000);
      }
    } finally {
      setIsRefreshing(false);
    }
  };

  // 取得使用者預設手續費折數（優先沿用現有持股設定或 localStorage，預設 60 折）
  const getDefaultFeeDiscount = useCallback((): number => {
    const existingDiscount = portfolio.find(
      (p) => typeof p.feeDiscount === 'number' && !isNaN(p.feeDiscount) && p.feeDiscount > 0
    )?.feeDiscount;
    if (existingDiscount) return existingDiscount;
    try {
      const saved = localStorage.getItem('tw_swing_fee_discount');
      if (saved) {
        const parsed = parseFloat(saved);
        if (!isNaN(parsed) && parsed >= 10 && parsed <= 100) return parsed;
      }
    } catch {}
    return 60;
  }, [portfolio]);

  // 開啟「建立自選持股確認」小視窗（v5.0.0 自動附加量化實測結構化標籤）
  const openAddPortfolioDialog = useCallback(
    (draft: PendingPortfolioDraft) => {
      const safePrice = draft.currentPrice > 0 ? Number(draft.currentPrice.toFixed(2)) : 0;
      const safeStop =
        draft.stopLossPrice > 0
          ? Number(draft.stopLossPrice.toFixed(2))
          : Number((safePrice * 0.93).toFixed(2));
      const safeTarget =
        draft.targetPrice > 0
          ? Number(draft.targetPrice.toFixed(2))
          : Number((safePrice * 1.2).toFixed(2));

      const activeRegime =
        marketData?.marketRegime ||
        screenerData?.marketRegime ||
        turnaroundData?.marketRegime;
      const isBear = Boolean(activeRegime?.isBearMarketBrake || activeRegime?.isMarketNotStabilized);
      const scoreLabel =
        typeof draft.score === 'number' && !isNaN(draft.score)
          ? String(Math.round(draft.score))
          : '手動';
      const computedBias =
        typeof draft.bias20ma === 'number' && !isNaN(draft.bias20ma)
          ? draft.bias20ma
          : draft.ma20 && draft.ma20 > 0 && safePrice > 0
          ? Number((((safePrice - draft.ma20) / draft.ma20) * 100).toFixed(1))
          : null;
      const biasStr =
        computedBias !== null
          ? `${computedBias >= 0 ? '+' : ''}${computedBias.toFixed(1)}%`
          : 'N/A';
      const testTag = `[實測|大盤:${isBear ? '空頭' : '多頭'}|評分:${scoreLabel}|乖離:${biasStr}]`;
      const baseDefaultNotes = (draft.defaultNotes || '').trim();
      const taggedDefaultNotes = baseDefaultNotes.includes('[實測|')
        ? baseDefaultNotes
        : baseDefaultNotes
        ? `${baseDefaultNotes} ${testTag}`
        : testTag;

      setPendingAddDraft({ ...draft, defaultNotes: taggedDefaultNotes });
      setAddDialogEntryPrice(safePrice);
      setAddDialogLots(1);
      setAddDialogFeeDiscount(getDefaultFeeDiscount());
      setAddDialogStopLoss(safeStop);
      setAddDialogTargetPrice(safeTarget);
      setAddDialogNotes('');
    },
    [getDefaultFeeDiscount, marketData, screenerData, turnaroundData]
  );

  // 確認加入自選並同步至 Supabase
  const handleConfirmAddPortfolio = () => {
    if (!pendingAddDraft) return;
    if (!addDialogEntryPrice || addDialogEntryPrice <= 0 || addDialogLots < 1) return;

    const feeDiscount = Math.min(100, Math.max(10, Number(addDialogFeeDiscount) || 60));
    const entryPrice = Number(addDialogEntryPrice.toFixed(2));
    const sharesLots = Math.max(1, Math.floor(addDialogLots));
    const stopLossPrice =
      addDialogStopLoss > 0 ? Number(addDialogStopLoss.toFixed(2)) : pendingAddDraft.stopLossPrice;
    const targetPrice =
      addDialogTargetPrice > 0
        ? Number(addDialogTargetPrice.toFixed(2))
        : pendingAddDraft.targetPrice;

    const trimmedUserNotes = addDialogNotes.trim();
    const tagMatch = pendingAddDraft.defaultNotes.match(/\[實測\|[^\]]+\]/);
    const resolvedNotes = trimmedUserNotes
      ? tagMatch && !trimmedUserNotes.includes('[實測|')
        ? `${trimmedUserNotes} ${tagMatch[0]}`
        : trimmedUserNotes
      : pendingAddDraft.defaultNotes;

    const newItem: PortfolioStockItem = {
      id: `${pendingAddDraft.symbol}-${Date.now()}`,
      symbol: pendingAddDraft.symbol,
      name: pendingAddDraft.name,
      entryPrice,
      currentPrice: pendingAddDraft.currentPrice,
      change: pendingAddDraft.change,
      changePercent: pendingAddDraft.changePercent,
      updateTime: pendingAddDraft.updateTime,
      sharesLots,
      feeDiscount,
      stopLossPrice,
      targetPrice,
      entryDate: new Date().toISOString().split('T')[0],
      notes: resolvedNotes,
      strategyType: pendingAddDraft.strategyType,
      ma5: pendingAddDraft.ma5,
      ma10: pendingAddDraft.ma10,
      ma20: pendingAddDraft.ma20,
      trustNetBuyDays: pendingAddDraft.trustNetBuyDays,
      trustNetBuyLots: pendingAddDraft.trustNetBuyLots,
    };

    try {
      localStorage.setItem('tw_swing_fee_discount', String(feeDiscount));
    } catch {}

    setPortfolio((prev) => {
      const next = [newItem, ...prev.filter((p) => p.symbol !== pendingAddDraft.symbol)];
      try {
        localStorage.setItem('tw_swing_portfolio', JSON.stringify(next));
      } catch {}
      syncUserPortfolioToServer(next, initialCapital);
      return next;
    });

    // 若該標的原本在「積極觀察清單」中，確認建倉後自動移出觀察清單避免重複推播
    setWatchRadarList((prev) => {
      if (!prev.some((w) => w.symbol === pendingAddDraft.symbol)) return prev;
      const next = prev.filter((w) => w.symbol !== pendingAddDraft.symbol);
      try {
        localStorage.setItem('tw_swing_watch_radar', JSON.stringify(next));
      } catch {}
      saveWatchRadarListToServer(next);
      return next;
    });

    setPendingAddDraft(null);
  };

  // v3.8.0：切換加入／移出「👁️ 積極觀察清單」（強勢動能）
  const handleToggleMomentumWatchRadar = (stock: ScreenerStockItem) => {
    setWatchRadarList((prev) => {
      const exists = prev.some((w) => w.symbol === stock.symbol);
      let next: WatchRadarItem[];
      if (exists) {
        next = prev.filter((w) => w.symbol !== stock.symbol);
      } else {
        const rawTargetEntry = Number((stock.suggestedEntryPrice || stock.price).toFixed(2));
        const rawStopLoss =
          stock.stopLossPrice > 0
            ? stock.stopLossPrice
            : stock.ma20 > 0
            ? Number(Math.min(stock.ma20 * 0.97, stock.price * 0.95).toFixed(2))
            : Number((stock.price * 0.95).toFixed(2));
        const safeStopLoss =
          rawStopLoss > 0 && rawStopLoss < rawTargetEntry
            ? Number(rawStopLoss.toFixed(2))
            : Number((Math.min(rawTargetEntry, stock.price) * 0.95).toFixed(2));
        const newItem: WatchRadarItem = {
          symbol: stock.symbol,
          name: stock.name,
          strategyType: 'momentum',
          targetEntryPrice: rawTargetEntry,
          stopLossPrice: safeStopLoss,
          targetPrice: Number(stock.targetPrice.toFixed(2)),
          volumeAvg5d: stock.volumeAvg5d,
          addedAt: new Date().toISOString(),
          note: stock.actionNote || `強勢動能 (評分 ${stock.buyRatingScore ?? '-'})`,
        };
        next = [newItem, ...prev];
      }
      try {
        localStorage.setItem('tw_swing_watch_radar', JSON.stringify(next));
      } catch {}
      saveWatchRadarListToServer(next);
      return next;
    });
  };

  // v3.8.0：切換加入／移出「👁️ 積極觀察清單」（低基期轉型）
  const handleToggleTurnaroundWatchRadar = (stock: TurnaroundStockItem) => {
    setWatchRadarList((prev) => {
      const exists = prev.some((w) => w.symbol === stock.symbol);
      let next: WatchRadarItem[];
      if (exists) {
        next = prev.filter((w) => w.symbol !== stock.symbol);
      } else {
        const isLeftOrWatch =
          stock.turnaroundTier === 'LEFT_PROBE' || stock.turnaroundTier === 'WATCH_POOL';
        const resolvedTarget =
          isLeftOrWatch && stock.ma20 !== undefined
            ? Number(stock.ma20.toFixed(1))
            : stock.targetPrice ?? Number((stock.price * 1.35).toFixed(1));
        const rawTargetEntry = Number((stock.suggestedEntryPrice || stock.price).toFixed(2));
        const resolvedStop =
          stock.trailingStopPrice && stock.trailingStopPrice > 0
            ? stock.trailingStopPrice
            : stock.stopLossPrice;
        const safeStopLoss =
          resolvedStop > 0 && resolvedStop < rawTargetEntry
            ? Number(resolvedStop.toFixed(2))
            : Number((Math.min(rawTargetEntry, stock.price) * 0.95).toFixed(1));
        const newItem: WatchRadarItem = {
          symbol: stock.symbol,
          name: stock.name,
          strategyType: 'turnaround',
          targetEntryPrice: rawTargetEntry,
          stopLossPrice: safeStopLoss,
          targetPrice: resolvedTarget,
          volumeAvg5d: stock.volumeAvg5d,
          addedAt: new Date().toISOString(),
          note: stock.positionLabel || '低基期價值轉型觀察',
        };
        next = [newItem, ...prev];
      }
      try {
        localStorage.setItem('tw_swing_watch_radar', JSON.stringify(next));
      } catch {}
      saveWatchRadarListToServer(next);
      return next;
    });
  };

  const handleRemoveWatchRadarItem = (symbol: string) => {
    setWatchRadarList((prev) => {
      const next = prev.filter((w) => w.symbol !== symbol);
      try {
        localStorage.setItem('tw_swing_watch_radar', JSON.stringify(next));
      } catch {}
      saveWatchRadarListToServer(next);
      return next;
    });
  };

  // v4.9.0：從個股體檢視窗或個股詳情視窗切換加入／移出「👁️ 積極觀察清單」（含官方處置股攔截與 Supabase 同步）
  const handleToggleWatchRadarFromLookup = async (payload: {
    symbol: string;
    name?: string;
    price: number;
    ma20?: number;
    suggestedEntryPrice?: number;
    stopLossPrice?: number;
    targetPrice?: number;
    volumeAvg5d?: number;
    strategyType?: 'momentum' | 'turnaround';
    note?: string;
    officialDisposition?: { symbol: string; period: string; reason: string } | null;
    source?: 'audit' | 'detail';
  }): Promise<{ blockedMessage?: string }> => {
    const cleanSymbol = String(payload.symbol || '').trim();
    if (!cleanSymbol) return {};

    const alreadyExists = watchRadarList.some((w) => w.symbol === cleanSymbol);
    if (alreadyExists) {
      setWatchRadarList((prev) => {
        const next = prev.filter((w) => w.symbol !== cleanSymbol);
        try {
          localStorage.setItem('tw_swing_watch_radar', JSON.stringify(next));
        } catch {}
        saveWatchRadarListToServer(next);
        return next;
      });
      return {};
    }

    // 沿用 v4.8.0 官方處置股檢查邏輯：處置期間阻止加入積極觀察並提示原因
    let disposition =
      payload.officialDisposition ??
      watchRadarQuotes[cleanSymbol]?.officialDisposition ??
      watchlistQuotes[cleanSymbol]?.officialDisposition ??
      null;

    if (payload.officialDisposition === undefined && !disposition) {
      try {
        const quotes = await fetchBatchQuotes([cleanSymbol]);
        const matched = quotes.find((q) => q.symbol === cleanSymbol);
        if (matched?.officialDisposition) {
          disposition = matched.officialDisposition;
        }
      } catch {}
    }

    if (disposition) {
      const blockedMessage = `🚨 ${cleanSymbol} ${payload.name || ''} 目前為官方處置股（${disposition.period}｜${
        disposition.reason || '分盤交易流動性受限'
      }），已自動阻止加入積極觀察清單。`;
      setErrorMessage(blockedMessage);
      setTimeout(() => setErrorMessage(null), 6000);
      return { blockedMessage };
    }

    const basePrice = Number(payload.price || 0);
    const rawTargetEntry = Number(
      (payload.suggestedEntryPrice && payload.suggestedEntryPrice > 0
        ? payload.suggestedEntryPrice
        : basePrice
      ).toFixed(2)
    );
    const ma20Val = payload.ma20 && payload.ma20 > 0 ? payload.ma20 : 0;
    const unifiedStop =
      ma20Val > 0 ? Math.min(ma20Val * 0.97, basePrice * 0.95) : basePrice * 0.95;
    const preferredStop =
      payload.stopLossPrice && payload.stopLossPrice > 0 ? payload.stopLossPrice : unifiedStop;
    const safeStopLoss =
      preferredStop > 0 && preferredStop < rawTargetEntry
        ? Number(preferredStop.toFixed(1))
        : Number((Math.min(rawTargetEntry, basePrice > 0 ? basePrice : rawTargetEntry) * 0.95).toFixed(1));
    const resolvedTarget =
      payload.targetPrice && payload.targetPrice > 0
        ? Number(payload.targetPrice.toFixed(1))
        : Number((basePrice * 1.15).toFixed(1));

    const newItem: WatchRadarItem = {
      symbol: cleanSymbol,
      name: payload.name || `股票${cleanSymbol}`,
      strategyType: payload.strategyType || 'momentum',
      targetEntryPrice: rawTargetEntry,
      stopLossPrice: safeStopLoss,
      targetPrice: resolvedTarget,
      volumeAvg5d: payload.volumeAvg5d,
      addedAt: new Date().toISOString(),
      note:
        payload.note ||
        (payload.source === 'audit' ? '個股體檢加入觀察' : '主力籌碼詳情加入觀察'),
    };

    setWatchRadarList((prev) => {
      if (prev.some((w) => w.symbol === cleanSymbol)) return prev;
      const next = [newItem, ...prev];
      try {
        localStorage.setItem('tw_swing_watch_radar', JSON.stringify(next));
      } catch {}
      saveWatchRadarListToServer(next);
      return next;
    });
    return {};
  };

  const handleConvertWatchRadarToPortfolio = (item: WatchRadarItem) => {
    const liveQuote = watchRadarQuotes[item.symbol];
    const fromMomentum = screenerData?.allStocks?.find((s) => s.symbol === item.symbol);
    const fromTurnaround = turnaroundData?.allStocks?.find((s) => s.symbol === item.symbol);

    const livePrice =
      (liveQuote && liveQuote.price > 0 ? liveQuote.price : 0) ||
      fromMomentum?.price ||
      fromTurnaround?.price ||
      item.targetEntryPrice;
    const entryAnchor = item.targetEntryPrice > 0 ? item.targetEntryPrice : livePrice;
    const safeStopLoss =
      item.stopLossPrice > 0 && item.stopLossPrice < entryAnchor
        ? item.stopLossPrice
        : Number((Math.min(entryAnchor, livePrice > 0 ? livePrice : entryAnchor) * 0.95).toFixed(1));

    openAddPortfolioDialog({
      symbol: item.symbol,
      name: item.name,
      currentPrice: livePrice,
      suggestedEntryPrice: entryAnchor,
      stopLossPrice: safeStopLoss,
      targetPrice:
        item.targetPrice && item.targetPrice > 0
          ? item.targetPrice
          : Number((livePrice * 1.2).toFixed(2)),
      strategyType: item.strategyType,
      defaultNotes: item.note
        ? `【積極觀察轉建倉】${item.note}`
        : `【積極觀察轉建倉】目標價 $${item.targetEntryPrice}`,
      ma5: fromMomentum?.ma5 ?? fromTurnaround?.ma5,
      ma10: fromMomentum?.ma10,
      ma20: fromMomentum?.ma20 ?? fromTurnaround?.ma20,
      trustNetBuyDays: fromMomentum?.consecutiveTrustDays,
      trustNetBuyLots: fromMomentum?.trustNetLots,
      change: liveQuote?.change ?? fromMomentum?.change ?? fromTurnaround?.change,
      changePercent:
        liveQuote?.changePercent ?? fromMomentum?.changePercent ?? fromTurnaround?.changePercent,
      updateTime: liveQuote?.updateTime,
      score: fromMomentum?.buyRatingScore ?? fromTurnaround?.buyRatingScore ?? null,
      bias20ma:
        fromMomentum?.bias20ma ??
        (fromTurnaround?.ma20 && fromTurnaround.ma20 > 0
          ? Number((((livePrice - fromTurnaround.ma20) / fromTurnaround.ma20) * 100).toFixed(1))
          : null),
    });
  };

  // Add / Remove from Portfolio (Momentum) — 加入時先彈出開倉確認視窗
  const handleToggleMomentumPortfolio = (stock: ScreenerStockItem) => {
    const exists = portfolio.some((p) => p.symbol === stock.symbol);
    if (exists) {
      setPortfolio((prev) => {
        const next = prev.filter((p) => p.symbol !== stock.symbol);
        try {
          localStorage.setItem('tw_swing_portfolio', JSON.stringify(next));
        } catch {}
        syncUserPortfolioToServer(next, initialCapital);
        return next;
      });
      return;
    }

    const suggestedStop =
      stock.stopLossPrice > 0
        ? stock.stopLossPrice
        : stock.ma20 > 0
        ? Number(Math.min(stock.ma20 * 0.97, stock.price * 0.95).toFixed(2))
        : Number((stock.price * 0.95).toFixed(2));

    openAddPortfolioDialog({
      symbol: stock.symbol,
      name: stock.name,
      currentPrice: stock.price,
      suggestedEntryPrice: stock.suggestedEntryPrice || stock.price,
      stopLossPrice: suggestedStop,
      targetPrice: stock.targetPrice,
      strategyType: 'momentum',
      defaultNotes: `【強勢動能】${stock.actionNote}`,
      ma5: stock.ma5,
      ma10: stock.ma10,
      ma20: stock.ma20,
      trustNetBuyDays: stock.consecutiveTrustDays,
      trustNetBuyLots: stock.trustNetLots,
      change: stock.change,
      changePercent: stock.changePercent,
      score: stock.buyRatingScore ?? null,
      bias20ma: stock.bias20ma,
    });
  };

  // Add / Remove from Portfolio (Turnaround) — 加入時先彈出開倉確認視窗
  const handleToggleTurnaroundPortfolio = (stock: TurnaroundStockItem) => {
    const exists = portfolio.some((p) => p.symbol === stock.symbol);
    if (exists) {
      setPortfolio((prev) => {
        const next = prev.filter((p) => p.symbol !== stock.symbol);
        try {
          localStorage.setItem('tw_swing_portfolio', JSON.stringify(next));
        } catch {}
        syncUserPortfolioToServer(next, initialCapital);
        return next;
      });
      return;
    }

    const isLeftOrWatch =
      stock.turnaroundTier === 'LEFT_PROBE' || stock.turnaroundTier === 'WATCH_POOL';
    const resolvedTarget =
      isLeftOrWatch && stock.ma20 !== undefined
        ? Number(stock.ma20.toFixed(1))
        : stock.targetPrice ?? Number((stock.price * 1.35).toFixed(1));
    const resolvedStop =
      stock.trailingStopPrice && stock.trailingStopPrice > 0
        ? stock.trailingStopPrice
        : stock.stopLossPrice;

    openAddPortfolioDialog({
      symbol: stock.symbol,
      name: stock.name,
      currentPrice: stock.price,
      suggestedEntryPrice: stock.suggestedEntryPrice || stock.price,
      stopLossPrice: resolvedStop,
      targetPrice: resolvedTarget,
      strategyType: 'turnaround',
      defaultNotes: `【價值轉型】${stock.positionLabel}，${stock.catalyst}`,
      ma5: stock.ma5,
      ma20: stock.ma20,
      change: stock.change,
      changePercent: stock.changePercent,
      score: stock.buyRatingScore ?? null,
      bias20ma:
        stock.ma20 && stock.ma20 > 0
          ? Number((((stock.price - stock.ma20) / stock.ma20) * 100).toFixed(1))
          : null,
    });
  };

  // 從「個股量化健檢」開啟開倉確認小視窗
  const handleOpenAddPortfolioFromAudit = async (
    symbol: string,
    auditData?: StrategyAuditResponse | null
  ): Promise<boolean> => {
    try {
      if (auditData && auditData.price > 0) {
        const isTurnaround =
          Boolean(auditData.turnaround?.isMatched) && !auditData.momentum?.isMatched;
        const hardStop =
          auditData.ma20 > 0 && auditData.price >= auditData.ma20
            ? Number(Math.max(auditData.ma20 * 0.97, auditData.price * 0.92).toFixed(2))
            : Number((auditData.price * 0.93).toFixed(2));
        const target = isTurnaround
          ? auditData.ma20 > auditData.price
            ? Number(auditData.ma20.toFixed(1))
            : Number((auditData.price * 1.25).toFixed(1))
          : Number((auditData.price * 1.2).toFixed(1));

        openAddPortfolioDialog({
          symbol: auditData.symbol,
          name: auditData.name || `股票${auditData.symbol}`,
          currentPrice: auditData.price,
          suggestedEntryPrice: auditData.price,
          stopLossPrice: hardStop,
          targetPrice: target,
          strategyType: isTurnaround ? 'turnaround' : 'momentum',
          defaultNotes: `【個股健檢】${auditData.industryTheme || '量化觀察標的'}`,
          ma5: auditData.ma5,
          ma10: auditData.ma10,
          ma20: auditData.ma20,
          change: auditData.change,
          changePercent: auditData.changePercent,
          updateTime: auditData.updateTime,
          score: null,
          bias20ma: auditData.bias20ma,
        });
        return true;
      }

      const clean = symbol.trim();
      if (!clean) return false;
      const quotes = await fetchBatchQuotes([clean]);
      if (quotes.length === 0 || quotes[0].price <= 0) return false;
      const q = quotes[0];
      openAddPortfolioDialog({
        symbol: q.symbol,
        name: q.name || `股票${q.symbol}`,
        currentPrice: q.price,
        suggestedEntryPrice: q.price,
        stopLossPrice: Number((q.price * 0.93).toFixed(2)),
        targetPrice: Number((q.price * 1.2).toFixed(2)),
        strategyType: 'momentum',
        defaultNotes: `【個股健檢】${q.industryTheme || '波段觀察標的'}`,
        change: q.change,
        changePercent: q.changePercent,
        updateTime: q.updateTime,
      });
      return true;
    } catch (e) {
      console.error('Failed to open add portfolio dialog from audit:', e);
      return false;
    }
  };

  const handleUpdatePortfolioItem = (id: string, updates: Partial<PortfolioStockItem>) => {
    setPortfolio((prev) => {
      const next = prev.map((item) => (item.id === id ? { ...item, ...updates } : item));
      try {
        localStorage.setItem('tw_swing_portfolio', JSON.stringify(next));
      } catch {}
      syncUserPortfolioToServer(next, initialCapital);
      return next;
    });
  };

  const handleRemovePortfolioItem = (id: string) => {
    setPortfolio((prev) => {
      const next = prev.filter((item) => item.id !== id);
      try {
        localStorage.setItem('tw_swing_portfolio', JSON.stringify(next));
      } catch {}
      syncUserPortfolioToServer(next, initialCapital);
      return next;
    });
  };

  const handleRemovePortfolioItemBySymbol = (symbol: string) => {
    setPortfolio((prev) => {
      const next = prev.filter((item) => item.symbol !== symbol);
      try {
        localStorage.setItem('tw_swing_portfolio', JSON.stringify(next));
      } catch {}
      syncUserPortfolioToServer(next, initialCapital);
      return next;
    });
  };

  // 批次即時刷新自選股最新撮合報價（解耦 Supabase 同步，僅更新 watchlistQuotes 與顯示）
  const refreshWatchlistQuotes = useCallback(async () => {
    if (portfolio.length === 0) return;
    const symbols = Array.from(new Set(portfolio.map((p) => p.symbol)));
    setIsRefreshingWatchlistQuotes(true);
    try {
      const quotes = await fetchBatchQuotes(symbols);
      if (quotes.length > 0) {
        const quoteMap: Record<string, BatchQuoteItem> = {};
        for (const q of quotes) {
          quoteMap[q.symbol] = q;
        }
        setWatchlistQuotes((prev) => ({ ...prev, ...quoteMap }));
        setLastWatchlistQuotesUpdatedAt(
          new Date().toLocaleTimeString('zh-TW', { timeZone: 'Asia/Taipei' })
        );
      }
    } catch (e) {
      console.error('Failed to refresh watchlist quotes:', e);
    } finally {
      setIsRefreshingWatchlistQuotes(false);
    }
  }, [portfolio]);

  // 自選股清單自動與週期性同步最新現價
  useEffect(() => {
    if (portfolio.length > 0) {
      refreshWatchlistQuotes();
    }
  }, [portfolio.length]);

  useEffect(() => {
    if (portfolio.length === 0) return;
    // 自選股頁面 15 秒更新一次，其他頁面 30 秒背景更新
    const intervalMs = activeModule === 'watchlist' ? 15000 : 30000;
    const timer = setInterval(() => {
      refreshWatchlistQuotes();
    }, intervalMs);
    return () => clearInterval(timer);
  }, [portfolio.length, activeModule, refreshWatchlistQuotes]);

  // 手動輸入台股代號、中文或常見英文新增自選股
  const handleAddStockBySymbol = async (inputQuery: string): Promise<boolean> => {
    try {
      const clean = inputQuery.trim();
      if (!clean) return false;

      const quotes = await fetchBatchQuotes([clean]);
      if (quotes.length === 0 || quotes[0].price <= 0) return false;
      const q = quotes[0];
      const symbol = q.symbol;

      const newItem: PortfolioStockItem = {
        id: `${symbol}-${Date.now()}`,
        symbol: q.symbol,
        name: q.name || `股票${symbol}`,
        entryPrice: q.price,
        currentPrice: q.price,
        change: q.change,
        changePercent: q.changePercent,
        sharesLots: 1,
        stopLossPrice: Number((q.price * 0.95).toFixed(2)),
        targetPrice: Number((q.price * 1.25).toFixed(2)),
        entryDate: new Date().toISOString().split('T')[0],
        updateTime: q.updateTime,
        notes: `【自選加入】${q.industryTheme || '波段觀察標的'}`,
        strategyType: 'momentum',
      };

      const next = [newItem, ...portfolio.filter((p) => p.symbol !== symbol)];
      setPortfolio(next);
      setWatchlistQuotes((prev) => ({ ...prev, [symbol]: q }));
      try {
        localStorage.setItem('tw_swing_portfolio', JSON.stringify(next));
      } catch {}
      syncUserPortfolioToServer(next, initialCapital);
      return true;
    } catch (e) {
      console.error('Failed to add stock by symbol:', e);
      return false;
    }
  };


  // 產業黑名單防護驗證 (電信三雄、金融證券期貨保險、公用事業油電燃氣、建商營造與入帳扭曲資產股)
  const isBlacklisted = useCallback((symbol: string, name: string) => {
    if (['2412', '3045', '4904', '3682', '4906', '6145', '8171'].includes(symbol)) return true;
    if (symbol.startsWith('28') || symbol.startsWith('58') || symbol.startsWith('60')) return true;
    if (symbol === '2101' || symbol.startsWith('25')) return true;
    if (['9908', '8926', '9918', '9926', '9931', '9937', '8931', '6505', '9933', '8924', '9934', '9941', '9942'].includes(symbol)) return true;
    if (/金控|銀行|證券|人壽|產險|保險|期貨|票券|產物|金融|證$|期$/.test(name)) return true;
    if (/電信|電訊|遠傳|台灣大|中華電|瓦斯|天然氣|電力|汽電|油電|公用事業|自來水|水資源|建設|營造|地產/.test(name)) return true;
    return false;
  }, []);

  // v3.8.1 雙重流動性濾網（<100元：均量 >=3,000張且均額 >=1.5億；>=100元：均量 >=1,500張且均額 >=2億）
  const passesLiquidityFilter = useCallback((price?: number, volumeAvg5d?: number) => {
    if (!price || price <= 0 || !volumeAvg5d || volumeAvg5d <= 0) return false;
    const avgTurnover5d = price * volumeAvg5d * 1000;
    if (price < 100) {
      return volumeAvg5d >= 3000 && avgTurnover5d >= 150_000_000;
    }
    return volumeAvg5d >= 1500 && avgTurnover5d >= 200_000_000;
  }, []);

  // Filtered Momentum stocks
  const displayedMomentumStocks = useMemo(() => {
    if (!screenerData) return [];
    let list = screenerTab === 'matched' ? screenerData.screenerList : screenerData.allStocks;

    // 嚴格剔除產業黑名單
    list = list.filter((s) => !isBlacklisted(s.symbol, s.name));

    // v3.8.1 雙重流動性門檻 + 嚴格剔除跌破 20MA (BEARISH_BROKEN)、評分低於 50 分及 Beta < 0.5 死水股（保留 EARLY_REBOUND 早期反彈觀察）
    list = list.filter(
      (s) =>
        passesLiquidityFilter(s.price, s.volumeAvg5d) &&
        (s.entryTactic === 'EARLY_REBOUND' || (s.entryTactic !== 'BEARISH_BROKEN' && s.price >= s.ma20)) &&
        (s.buyRatingScore ?? 0) >= 50 &&
        !(s.beta1Y !== undefined && s.beta1Y < 0.5)
    );

    // 核心供應鏈白名單與業務特徵詞動態匹配（排除記憶體對 CoWoS 的干擾）
    if (selectedIndustryFilter !== 'all') {
      list = list.filter((s) => {
        const theme = `${s.industryTheme || ''} ${s.industry || ''} ${s.name}`;
        if (selectedIndustryFilter === 'ai') {
          return (
            AI_HARDWARE_SYMBOLS.has(s.symbol) ||
            s.industryTheme?.includes('AI') ||
            /伺服器|散熱|水冷|機殼|滑軌|導軌|伺服器電源|高階交換器|CCL|銅箔基板|AI晶片|AI/i.test(theme)
          );
        }
        if (selectedIndustryFilter === 'cowos') {
          return (
            (COWOS_EQUIPMENT_SYMBOLS.has(s.symbol) ||
              s.industryTheme?.includes('CoWoS') ||
              s.industryTheme?.includes('先進封裝') ||
              /先進封裝|CoWoS|半導體設備|晶圓設備|封裝設備|IC載板|ABF|晶圓測試|探針卡/i.test(theme)) &&
            !MEMORY_EXCLUDE_SYMBOLS.has(s.symbol) &&
            !/記憶體|DRAM|Flash|快閃/i.test(theme)
          );
        }
        if (selectedIndustryFilter === 'cpo') {
          return (
            CPO_PHOTONICS_SYMBOLS.has(s.symbol) ||
            s.industryTheme?.includes('CPO') ||
            s.industryTheme?.includes('矽光子') ||
            /矽光子|CPO|光收發|光通訊|光模組|光纖|雷射晶片|光主動元件/i.test(theme)
          );
        }
        if (selectedIndustryFilter === 'power') {
          return (
            POWER_GRID_SYMBOLS.has(s.symbol) ||
            s.industryTheme?.includes('重電') ||
            s.industryTheme?.includes('電網') ||
            /重電|變壓器|配電盤|高壓線纜|電線電纜|儲能|綠能|離岸風電|太陽能電廠/i.test(theme)
          );
        }
        if (selectedIndustryFilter === 'turnaround') {
          return (
            s.industryTheme?.includes('轉型') ||
            s.industryTheme?.includes('轉機') ||
            /高值化|循環材料|車用電子轉型|營運轉機|脫離谷底|塑化轉型|轉型/i.test(theme)
          );
        }
        return true;
      });
    }

    // v4.0.0 全市場／今日資金熱度族群精準篩選（支援 Fugle 類股關鍵字對應與選股池精確比對）
    if (selectedHotSector) {
      const activeSector = screenerData.hotSectors?.find((h) => h.industryTheme === selectedHotSector);
      const keywords = activeSector?.matchKeywords || [];
      list = list.filter((s) => {
        const theme = (s.industryTheme || s.industry || '').trim();
        if (theme === selectedHotSector) return true;
        if (keywords.length > 0) {
          const text = `${s.industryTheme || ''} ${s.industry || ''} ${s.name || ''}`.toLowerCase();
          return keywords.some((kw) => text.includes(kw.toLowerCase()));
        }
        return false;
      });
    }

    if (searchQuery.trim()) {
      const q = searchQuery.trim().toLowerCase();
      list = list.filter(
        (s) =>
          s.symbol.toLowerCase().includes(q) ||
          s.name.toLowerCase().includes(q) ||
          s.industry.toLowerCase().includes(q)
      );
    }
    // 預設依建議買入評分 (0 ~ 100分) 由大到小排序
    return [...list].sort((a, b) => (b.buyRatingScore ?? 0) - (a.buyRatingScore ?? 0));
  }, [
    screenerData,
    screenerTab,
    searchQuery,
    selectedIndustryFilter,
    selectedHotSector,
    isBlacklisted,
    passesLiquidityFilter,
  ]);

  // Shared filters for Turnaround actionable buys & WATCH_POOL
  const matchesTurnaroundCommonFilters = useCallback(
    (s: TurnaroundStockItem) => {
      if (isBlacklisted(s.symbol, s.name)) return false;
      if (!passesLiquidityFilter(s.price, s.volumeAvg5d)) return false;
      if (s.beta1Y !== undefined && s.beta1Y < 0.5) return false;

      if (selectedIndustryFilter !== 'all') {
        const theme = `${s.industryTheme || ''} ${s.industry || ''} ${s.catalyst || ''} ${s.name}`;
        if (selectedIndustryFilter === 'ai') {
          if (
            !(
              AI_HARDWARE_SYMBOLS.has(s.symbol) ||
              s.industryTheme?.includes('AI') ||
              /伺服器|散熱|水冷|機殼|滑軌|導軌|伺服器電源|高階交換器|CCL|銅箔基板|AI晶片|AI/i.test(theme)
            )
          ) {
            return false;
          }
        } else if (selectedIndustryFilter === 'cowos') {
          if (
            !(
              (COWOS_EQUIPMENT_SYMBOLS.has(s.symbol) ||
                s.industryTheme?.includes('CoWoS') ||
                s.industryTheme?.includes('先進封裝') ||
                /先進封裝|CoWoS|半導體設備|晶圓設備|封裝設備|IC載板|ABF|晶圓測試|探針卡/i.test(theme)) &&
              !MEMORY_EXCLUDE_SYMBOLS.has(s.symbol) &&
              !/記憶體|DRAM|Flash|快閃/i.test(theme)
            )
          ) {
            return false;
          }
        } else if (selectedIndustryFilter === 'cpo') {
          if (
            !(
              CPO_PHOTONICS_SYMBOLS.has(s.symbol) ||
              s.industryTheme?.includes('CPO') ||
              s.industryTheme?.includes('矽光子') ||
              /矽光子|CPO|光收發|光通訊|光模組|光纖|雷射晶片|光主動元件/i.test(theme)
            )
          ) {
            return false;
          }
        } else if (selectedIndustryFilter === 'power') {
          if (
            !(
              POWER_GRID_SYMBOLS.has(s.symbol) ||
              s.industryTheme?.includes('重電') ||
              s.industryTheme?.includes('電網') ||
              /重電|變壓器|配電盤|高壓線纜|電線電纜|儲能|綠能|離岸風電|太陽能電廠/i.test(theme)
            )
          ) {
            return false;
          }
        } else if (selectedIndustryFilter === 'turnaround') {
          if (
            !(
              s.industryTheme?.includes('轉型') ||
              s.industryTheme?.includes('轉機') ||
              /高值化|循環材料|車用電子轉型|營運轉機|脫離谷底|塑化轉型|轉型/i.test(theme)
            )
          ) {
            return false;
          }
        }
      }

      if (searchQuery.trim()) {
        const q = searchQuery.trim().toLowerCase();
        if (
          !(
            s.symbol.toLowerCase().includes(q) ||
            s.name.toLowerCase().includes(q) ||
            s.industry.toLowerCase().includes(q) ||
            s.catalyst.toLowerCase().includes(q)
          )
        ) {
          return false;
        }
      }
      return true;
    },
    [selectedIndustryFilter, searchQuery, isBlacklisted, passesLiquidityFilter]
  );

  // Filtered Turnaround actionable buys (主清單僅顯示 RIGHT_BUY / LEFT_PROBE 且 >= 50 分)
  const displayedTurnaroundStocks = useMemo(() => {
    if (!turnaroundData) return [];
    const source = screenerTab === 'matched' ? turnaroundData.screenerList : turnaroundData.allStocks;
    const list = source.filter((s) => {
      if (!matchesTurnaroundCommonFilters(s)) return false;
      const score = s.buyRatingScore ?? 0;
      if (score < 50) return false;
      if (s.turnaroundTier) {
        return s.turnaroundTier === 'RIGHT_BUY' || s.turnaroundTier === 'LEFT_PROBE';
      }
      return (
        s.entryTactic === 'EARLY_REBOUND' ||
        (s.entryTactic !== 'BEARISH_BROKEN' && s.price >= (s.ma20 ?? s.stopLossPrice))
      );
    });
    return [...list].sort((a, b) => (b.buyRatingScore ?? 0) - (a.buyRatingScore ?? 0));
  }, [turnaroundData, screenerTab, matchesTurnaroundCommonFilters]);

  // Filtered Turnaround WATCH_POOL (基本面觀察池：buyRatingScore >= 40 且 籌碼分 >= 20，保留 >= 50 分但盤中降級標的，移至下方預設收合)
  const displayedTurnaroundWatchPool = useMemo(() => {
    if (!turnaroundData) return [];
    const list = turnaroundData.allStocks.filter((s) => {
      if (!matchesTurnaroundCommonFilters(s)) return false;
      if (s.turnaroundTier !== 'WATCH_POOL') return false;
      const score = s.buyRatingScore ?? 0;
      const chip = s.buyRatingBreakdown?.chip ?? 0;
      return score >= 40 && chip >= 20;
    });
    return [...list].sort((a, b) => (b.buyRatingScore ?? 0) - (a.buyRatingScore ?? 0));
  }, [turnaroundData, matchesTurnaroundCommonFilters]);

  // Portfolio items enriched with live current price & 4 health evaluation conditions
  const enrichedPortfolio = useMemo(() => {
    const stockPriceMap = new Map<string, number>();
    const stockMaMap = new Map<string, { ma5: number; ma10: number; ma20: number; trustDays: number }>();
    const stockStructureMap = new Map<string, MarketStructureResult>();

    if (screenerData?.allStocks) {
      for (const s of screenerData.allStocks) {
        stockPriceMap.set(s.symbol, s.price);
        stockMaMap.set(s.symbol, {
          ma5: s.ma5,
          ma10: s.ma10,
          ma20: s.ma20,
          trustDays: s.consecutiveTrustDays,
        });
        if (s.marketStructure) {
          stockStructureMap.set(s.symbol, s.marketStructure);
        }
      }
    }
    if (turnaroundData?.allStocks) {
      for (const s of turnaroundData.allStocks) {
        stockPriceMap.set(s.symbol, s.price);
        if (s.marketStructure && !stockStructureMap.has(s.symbol)) {
          stockStructureMap.set(s.symbol, s.marketStructure);
        }
      }
    }

    return portfolio.map((item) => {
      // 優先使用證交所 MIS 即時批次報價 (watchlistQuotes)
      const liveQuote = watchlistQuotes[item.symbol];
      const curPrice =
        (liveQuote && liveQuote.price > 0 ? liveQuote.price : undefined) ??
        stockPriceMap.get(item.symbol) ??
        item.currentPrice ??
        item.entryPrice;
      const change = liveQuote?.change ?? item.change;
      const changePercent = liveQuote?.changePercent ?? item.changePercent;
      const updateTime = liveQuote?.updateTime ?? item.updateTime;
      // Retrieve server-level chip diagnostic for this symbol
      const diag = watchlistDiagnostics[item.symbol];
      const maInfo = stockMaMap.get(item.symbol);
      const ma5 = diag?.ma5 ?? maInfo?.ma5 ?? item.ma5;
      const ma10 = diag?.ma10 ?? maInfo?.ma10 ?? item.ma10;
      const ma20 = diag?.ma20 ?? maInfo?.ma20 ?? item.ma20;
      const trustDays = maInfo?.trustDays ?? item.trustNetBuyDays ?? 2;

      // 精準台股交易成本計算：
      const feeDiscount = typeof item.feeDiscount === 'number' && !isNaN(item.feeDiscount) ? item.feeDiscount : 60;
      const discountRatio = feeDiscount / 100;
      const buyTotal = item.entryPrice * item.sharesLots * 1000;
      const curMarketTotal = curPrice * item.sharesLots * 1000;
      const buyFee = Math.max(20, Math.round(buyTotal * 0.001425 * discountRatio));
      const sellFee = Math.max(20, Math.round(curMarketTotal * 0.001425 * discountRatio));
      const sellTax = Math.round(curMarketTotal * 0.003); // 現股 0.3%
      const feeCostTotal = buyFee + sellFee + sellTax;
      const grossPL = Math.round(curMarketTotal - buyTotal);
      const netPL = grossPL - feeCostTotal;
      const netReturnPct = buyTotal > 0 ? Number(((netPL / buyTotal) * 100).toFixed(2)) : 0;
      const returnPct = item.entryPrice > 0 ? Number((((curPrice - item.entryPrice) / item.entryPrice) * 100).toFixed(2)) : 0;
      const unrealizedPL = grossPL;

      // 4 Health Risk Evaluation Conditions & Anti-Shakeout Dual Verification
      const healthAlerts: WatchlistAlertDetail[] = [];

      // Check if price breaks 20MA or stop loss price
      const isBelow20MA = ma20 !== undefined ? curPrice < ma20 : false;

      // 2. 均線走空 (必須同時滿足現價在 20MA 之下，且 5MA < 10MA < 20MA 空頭排列)
      const isMaBearish =
        curPrice < (ma20 ?? 0) &&
        ma5 !== undefined &&
        ma10 !== undefined &&
        ma20 !== undefined &&
        ma5 < ma10 &&
        ma10 < ma20;
      if (isMaBearish) {
        healthAlerts.push({
          type: 'MA_BEARISH',
          title: '均線轉為空頭排列',
          description: `現價在月線之下且短中天期均線轉為空頭發散 (5MA $${ma5.toFixed(1)} < 10MA $${ma10.toFixed(1)} < 20MA $${ma20.toFixed(1)})，趨勢結構破壞。`,
          severity: 'danger',
        });
      }

      // 3. 法人轉賣 (僅在動能股且投信明顯賣超 < -50 張時提醒，轉型股不因未買超而跳警訊)
      const isTrustSelling =
        (item.strategyType === 'momentum' || !item.strategyType) &&
        diag?.trustNetLots !== undefined
          ? diag.trustNetLots < -50
          : false;
      if (isTrustSelling) {
        healthAlerts.push({
          type: 'TRUST_SELLING',
          title: '法人由買轉賣出脫',
          description: `投信轉為明顯賣超 (${diag?.trustNetLots} 張)，法人籌碼認養力道減弱，留意籌碼調節賣壓。`,
          severity: 'warning',
        });
      }

      // 4. 決策評級與防洗盤機制 (SHAKEOUT_HOLD vs CONFIRMED_STOP_LOSS)
      let decisionRating: 'BUY' | 'HOLD' | 'TRIM' | 'SELL' | 'SHAKEOUT_HOLD' | 'CONFIRMED_STOP_LOSS' = 'BUY';

      if (diag) {
        decisionRating = diag.decisionRating;
        if (diag.decisionRating === 'SHAKEOUT_HOLD') {
          healthAlerts.push({
            type: 'SHAKEOUT_HOLD',
            title: '主力洗盤甩轎・建議續抱',
            description: diag.diagnosticNote || '雖跌破 20MA，但法人未出貨，融資大減浮額沉澱，判定為主力量縮洗盤，給予 1~2 日防守緩衝，暫不停損。',
            severity: 'shakeout',
          });
        } else if (diag.decisionRating === 'CONFIRMED_STOP_LOSS') {
          healthAlerts.push({
            type: 'CONFIRMED_STOP_LOSS',
            title: '破線出貨・執行停損',
            description: diag.diagnosticNote || '跌破 20MA 防守點，且伴隨法人大額出貨，多頭架構已破壞，請嚴格執行紀律出場。',
            severity: 'danger',
          });
        } else if (diag.decisionRating === 'SELL') {
          healthAlerts.push({
            type: 'RATING_BEARISH',
            title: '決策評級翻空 (SELL)',
            description: diag.diagnosticNote || '綜合技術與籌碼結構轉弱，建議紀律出場。',
            severity: 'danger',
          });
        } else if (diag.decisionRating === 'TRIM') {
          healthAlerts.push({
            type: 'RATING_BEARISH',
            title: '決策評級轉為減碼 (TRIM)',
            description: diag.diagnosticNote || '波段上攻動能趨緩，建議部分獲利了結或減碼防守。',
            severity: 'warning',
          });
        }
      } else {
        // Fallback evaluation if server diagnostic is pending:
        if (isBelow20MA || curPrice < item.stopLossPrice) {
          // If trust is still buying or net lots positive: identify as SHAKEOUT_HOLD
          if (trustDays > 0 || (item.trustNetBuyLots && item.trustNetBuyLots > 0)) {
            decisionRating = 'SHAKEOUT_HOLD';
            healthAlerts.push({
              type: 'SHAKEOUT_HOLD',
              title: '主力洗盤甩轎・建議續抱',
              description: `雖跌破 20MA 防守價，但法人籌碼未出脫（投信連買 ${trustDays} 日），判定為主力量縮洗盤，給予 1~2 日防守緩衝，暫不停損。`,
              severity: 'shakeout',
            });
          } else {
            decisionRating = 'CONFIRMED_STOP_LOSS';
            healthAlerts.push({
              type: 'CONFIRMED_STOP_LOSS',
              title: '破線出貨・執行停損',
              description: `跌破 20MA 防守點，多頭架構已破壞，請嚴格執行紀律出場。`,
              severity: 'danger',
            });
          }
        } else if (isMaBearish || isTrustSelling || curPrice < item.entryPrice * 0.96) {
          decisionRating = 'TRIM';
          healthAlerts.push({
            type: 'RATING_BEARISH',
            title: '決策評級轉為減碼 (TRIM)',
            description: `波段上攻動能趨緩，決策評級轉為「TRIM (減碼防守)」，建議獲利了結或縮減持股部位。`,
            severity: 'warning',
          });
        }
      }

      // If stock is SHAKEOUT_HOLD, isStopLossTriggered is overridden to false to prevent premature panic stop loss
      const finalStopLossTriggered = decisionRating === 'SHAKEOUT_HOLD' ? false : (curPrice < item.stopLossPrice || decisionRating === 'CONFIRMED_STOP_LOSS');
      const isTargetTriggered = curPrice >= item.targetPrice;

      return {
        ...item,
        currentPrice: curPrice,
        change,
        changePercent,
        updateTime,
        unrealizedPL,
        returnPct,
        feeDiscount,
        feeCostTotal,
        netPL,
        netReturnPct,
        isStopLossTriggered: finalStopLossTriggered,
        isTargetTriggered,
        ma5,
        ma10,
        ma20,
        trustNetBuyDays: trustDays,
        decisionRating,
        diagnosticNote: diag?.diagnosticNote,
        volumeLots: diag?.volumeLots,
        volumeAvg5d: diag?.volumeAvg5d,
        foreignNetLots: diag?.foreignNetLots,
        marginChangeLots: diag?.marginChangeLots,
        dispositionLight: diag?.dispositionLight,
        dispositionLabel: diag?.dispositionLabel,
        dispositionReason: diag?.dispositionReason,
        holdingTradingDays: diag?.holdingTradingDays,
        revenueYoY: diag?.revenueYoY,
        negativeNewsHits: diag?.negativeNewsHits,
        officialDisposition: liveQuote?.officialDisposition ?? null,
        marketStructure: stockStructureMap.get(item.symbol) ?? item.marketStructure ?? null,
        healthAlerts,
      };
    });
  }, [portfolio, screenerData, turnaroundData, watchlistQuotes, watchlistDiagnostics]);


  // Count of stocks currently triggering health alert in watchlist
  const alertWatchlistCount = useMemo(() => {
    return enrichedPortfolio.filter((p) => p.healthAlerts && p.healthAlerts.length > 0).length;
  }, [enrichedPortfolio]);

  const renderTurnaroundCard = (stock: TurnaroundStockItem) => {
    const inPortfolio = portfolio.some((p) => p.symbol === stock.symbol);

    return (
      <div
        key={stock.symbol}
        className={`rounded-3xl bg-slate-900 border p-5 sm:p-6 shadow-md transition-all flex flex-col justify-between ${
          stock.isTurnaroundMatched
            ? 'border-indigo-500/50 hover:border-indigo-500/80 bg-gradient-to-b from-slate-900 to-indigo-950/20'
            : 'border-slate-800 hover:border-slate-700'
        }`}
      >
        <div>
          {/* Card Header: 3-Tier Vertical Structure */}
          {/* Block 1: Basic Identity (Left) & Real-time Price (Right) */}
          <div className="flex items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-1.5 sm:gap-2 min-w-0">
              <button
                onClick={() => handleOpenStockDetail(stock.symbol)}
                className="text-xl font-black text-white hover:text-indigo-400 transition cursor-pointer text-left whitespace-nowrap"
                title="查看此股最近 5 日主力分點券商買賣超金額"
              >
                {stock.name}
              </button>
              <button
                onClick={() => handleOpenStockDetail(stock.symbol)}
                className="text-xs font-mono px-2 py-0.5 rounded bg-slate-800 text-slate-300 hover:bg-slate-700 transition cursor-pointer flex-shrink-0"
                title="查看此股最近 5 日主力分點券商買賣超金額"
              >
                {stock.symbol}
              </button>
              <span className="text-xs px-2.5 py-0.5 rounded-full bg-gradient-to-r from-indigo-500/15 to-purple-500/15 border border-indigo-500/30 text-indigo-200 font-semibold flex items-center gap-1 whitespace-nowrap flex-shrink-0">
                <Sparkles className="w-3 h-3 text-indigo-400 flex-shrink-0" />
                <span>{stock.industryTheme || stock.industry}</span>
              </span>
              {stock.turnaroundTierLabel && (
                <span
                  className={`text-[11px] px-2.5 py-0.5 rounded-full border font-bold whitespace-nowrap flex-shrink-0 ${
                    stock.turnaroundTier === 'RIGHT_BUY'
                      ? 'bg-emerald-500/15 border-emerald-500/40 text-emerald-300'
                      : stock.turnaroundTier === 'LEFT_PROBE'
                      ? 'bg-amber-500/15 border-amber-500/40 text-amber-300'
                      : 'bg-slate-800 border-slate-600 text-slate-300'
                  }`}
                >
                  {stock.turnaroundTierLabel}
                </span>
              )}
              {stock.holdingPeriodLabel && (
                <span className="text-[11px] px-2.5 py-0.5 rounded-full bg-cyan-500/15 border border-cyan-500/40 text-cyan-300 font-bold whitespace-nowrap flex-shrink-0">
                  {stock.holdingPeriodLabel}
                </span>
              )}
              {turnaroundData?.mode === 'intraday' && (
                <span className="text-[10px] px-2 py-0.5 rounded-full bg-emerald-500/15 border border-emerald-500/40 text-emerald-300 font-semibold flex items-center gap-1 whitespace-nowrap flex-shrink-0">
                  <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 animate-ping" />
                  盤中即時
                </span>
              )}
            </div>

            <div className="text-right flex-shrink-0 pr-1">
              <div className="text-2xl font-black text-white whitespace-nowrap">
                ${stock.price.toFixed(2)}
              </div>
              <div
                className={`text-xs sm:text-sm font-bold flex items-center justify-end whitespace-nowrap ${
                  stock.change >= 0 ? 'text-rose-400' : 'text-emerald-400'
                }`}
              >
                {stock.change >= 0 ? '+' : ''}
                {stock.change.toFixed(2)} (
                {stock.changePercent > 0 ? '+' : ''}
                {stock.changePercent.toFixed(2)}%)
              </div>
              {stock.alphaToday !== undefined && stock.alphaToday >= 1.0 && (
                <div className="mt-1 flex items-center justify-end">
                  <span className="px-1.5 py-0.5 rounded-md bg-amber-500/15 border border-amber-500/30 text-amber-300 text-[10px] sm:text-xs font-bold whitespace-nowrap">
                    🔥 強於大盤 +{stock.alphaToday.toFixed(1)}%
                  </span>
                </div>
              )}
            </div>
          </div>

          {/* Block 2: Buy Rating Badge Full Row */}
          <div className="mt-3 w-full space-y-1.5">
            {renderBuyRatingBadge(stock.buyRatingScore, stock.buyRatingStars, stock.buyRatingBreakdown)}
            {renderMarketStructureTags(stock.marketStructure)}
            {stock.isHighDayTrading && (
              <div className="flex items-center gap-2">
                <span className="px-2.5 py-1 rounded-xl bg-gradient-to-r from-orange-500/25 to-rose-500/20 border border-orange-500/60 text-orange-300 text-xs font-black flex items-center gap-1.5 shadow-sm">
                  <span>
                    {stock.dayTradingWarning ||
                      `⚠️ 高當沖/隔日沖籌碼凌亂${stock.dayTradingRatio != null ? `（當沖率 ${stock.dayTradingRatio.toFixed(1)}%）` : ''}`}
                  </span>
                </span>
              </div>
            )}
            {stock.isKdGoldenCrossLow && (
              <div className="flex items-center gap-2">
                <span className="px-2.5 py-1 rounded-xl bg-gradient-to-r from-emerald-500/20 to-cyan-500/20 border border-emerald-400/50 text-emerald-300 text-xs font-black flex items-center gap-1.5 shadow-sm">
                  <span>
                    📈 日KD低檔金叉
                    {stock.kdK !== undefined && stock.kdD !== undefined
                      ? ` (K ${stock.kdK} / D ${stock.kdD})`
                      : ''}
                  </span>
                </span>
              </div>
            )}
            {stock.isGoldenBreakout && (
              <div className="flex items-center gap-2">
                <span className="px-2.5 py-1 rounded-xl bg-gradient-to-r from-amber-500/20 to-rose-500/20 border border-amber-500/40 text-amber-300 text-xs font-black flex items-center gap-1.5 shadow-sm">
                  <span>🔥 黃金起漲訊號 (RSI {stock.rsi14 ?? 50} / ADX {stock.adx14 ?? 25})</span>
                </span>
              </div>
            )}
          </div>

          {/* Block 3: Moving Averages, Indicators and Position Display */}
          <div className="mt-2 text-xs text-slate-400 flex items-center justify-between flex-wrap gap-2">
            <div className="flex items-center gap-2">
              <span>5MA ${(stock.ma5 ?? stock.price).toFixed(1)} / 20MA ${(stock.ma20 ?? stock.stopLossPrice).toFixed(1)}</span>
              {stock.rsi14 !== undefined && (
                <span
                  className={`px-1.5 py-0.5 rounded border text-[11px] font-mono ${
                    stock.rsi14 >= 45 && stock.rsi14 <= 65
                      ? 'bg-amber-500/15 border-amber-500/30 text-amber-300 font-bold'
                      : 'bg-slate-800 border-slate-700 text-slate-300'
                  }`}
                  title="14日 RSI 相對強弱指標"
                >
                  RSI: {stock.rsi14}
                </span>
              )}
              {stock.adx14 !== undefined && (
                <span
                  className="px-1.5 py-0.5 rounded border border-slate-700 bg-slate-800 text-slate-300 text-[11px] font-mono"
                  title={`ADX 趨向指標: ${stock.adx14}`}
                >
                  ADX: {stock.adx14}
                </span>
              )}
            </div>
            <span className="text-indigo-400 font-semibold">
              {stock.positionLabel} (年低 ${formatPriceCompact(stock.yearLow)} ~ 年高 ${formatPriceCompact(stock.yearHigh)})
            </span>
          </div>

          {/* 詳細資訊展開/收合按鈕 */}
          <button
            type="button"
            onClick={() =>
              setExpandedCardSymbols((prev) => ({
                ...prev,
                [stock.symbol]: !prev[stock.symbol],
              }))
            }
            className="w-full mt-3 py-1.5 px-3 rounded-xl bg-slate-800/60 hover:bg-slate-800 border border-slate-700/60 text-xs font-semibold text-slate-300 hover:text-white transition-colors flex items-center justify-center gap-1.5 cursor-pointer shadow-sm select-none"
          >
            <span>📊 {expandedCardSymbols[stock.symbol] ? '收合詳細量化與法人明細 ▴' : '展開詳細量化與法人明細 ▾'}</span>
          </button>

          {/* 詳細數據折疊區 */}
          {expandedCardSymbols[stock.symbol] && (
            <div className="mt-3 space-y-3">
              {/* Position Bar */}
              <div>
                <div className="flex items-center justify-between text-[11px] text-slate-400 mb-1">
                  <span>近 1 年股價位階區間</span>
                  <span className={`font-bold ${stock.isLowBase ? 'text-indigo-300' : 'text-amber-400'}`}>
                    {stock.positionPct}% {stock.isLowBase ? '低檔安全區間' : '高於35%門檻'}
                  </span>
                </div>
                <div className="w-full h-2 rounded-full bg-slate-800 overflow-hidden flex">
                  <div
                    className="h-full bg-gradient-to-r from-emerald-500 via-indigo-500 to-rose-500"
                    style={{
                      width: `${Math.min(100, Math.max(5, stock.positionPct))}%`,
                    }}
                  />
                </div>
                <div className="flex justify-between text-[10px] text-slate-500 mt-0.5 font-mono">
                  <span>年低 ${formatPriceCompact(stock.yearLow)}</span>
                  <span className="text-indigo-400">35% 低檔閥值</span>
                  <span>年高 ${formatPriceCompact(stock.yearHigh)}</span>
                </div>
              </div>

              {/* Quant Indicators Row (5 Dimensions: 3 top + 2 bottom on desktop) */}
              <div className="grid grid-cols-2 sm:grid-cols-3 gap-2.5 text-center">
                <div
                  className={`p-2.5 rounded-xl border text-xs ${
                    stock.isRevGrowing
                      ? 'bg-indigo-500/10 border-indigo-500/30 text-indigo-300'
                      : 'bg-slate-950 border-slate-800 text-slate-400'
                  }`}
                >
                  <div className="text-[10px] text-slate-500 mb-0.5">最新營收年增率</div>
                  <div className="font-bold">YoY +{stock.revenueYoY.toFixed(1)}%</div>
                  {stock.cumulativeRevenueYoY !== null && stock.cumulativeRevenueYoY !== undefined && (
                    <div className="text-[11px] text-indigo-200/80 font-mono mt-0.5">
                      累計 {stock.cumulativeRevenueYoY >= 0 ? '+' : ''}{stock.cumulativeRevenueYoY.toFixed(1)}%
                    </div>
                  )}
                </div>

                <div
                  className={`p-2.5 rounded-xl border text-xs ${
                    stock.isProfitable
                      ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-300'
                      : 'bg-slate-950 border-slate-800 text-slate-400'
                  }`}
                >
                  <div className="text-[10px] text-slate-500 mb-0.5">近四季累計 EPS</div>
                  <div className="font-bold">
                    {stock.eps4Q !== null && stock.eps4Q !== undefined
                      ? `$${stock.eps4Q.toFixed(2)} 元`
                      : '未揭露'}
                  </div>
                </div>

                {(() => {
                  const hasMa20 = typeof stock.ma20 === 'number' && stock.ma20 > 0;
                  const isAboveMa20 = hasMa20 ? stock.price >= stock.ma20! : Boolean(stock.isSafeBottom);
                  return (
                    <div
                      className={`p-2.5 rounded-xl border text-xs ${
                        isAboveMa20
                          ? 'bg-purple-500/10 border-purple-500/30 text-purple-300'
                          : stock.price < stock.stopLossPrice
                          ? 'bg-rose-950/25 border-rose-800/40 text-rose-300'
                          : 'bg-slate-950 border-slate-800 text-slate-400'
                      }`}
                    >
                      <div className="text-[10px] text-slate-500 mb-0.5">20MA 剛性安全閥</div>
                      <div className="font-bold leading-snug">
                        {isAboveMa20 ? '站上20MA微揚' : '月線下築底觀察'}
                      </div>
                    </div>
                  );
                })()}

                {/* 20日 ATR% 波動度 */}
                <div className="p-2.5 rounded-xl border text-xs bg-slate-950 border-slate-800 text-slate-300">
                  <div className="text-[10px] text-slate-500 mb-0.5">20日 ATR% 波動度</div>
                  <div className="font-bold text-emerald-400">
                    {stock.atrPct ? `${stock.atrPct}%` : '≥2.2%'}
                  </div>
                  <div className="text-[11px] text-emerald-500 font-normal mt-0.5">≥2.2% 達標</div>
                </div>

                {/* 5日均量／成交金額流動性 */}
                <div className="p-2.5 rounded-xl border text-xs bg-slate-950 border-slate-800 text-slate-300">
                  <div className="text-[10px] text-slate-500 mb-0.5">5日均量 / 均額流動性</div>
                  <div className="font-bold text-sky-400">
                    {stock.volumeAvg5d ? `${stock.volumeAvg5d.toLocaleString()} 張` : '-'}
                  </div>
                  <div className="text-[11px] font-normal mt-0.5 flex flex-wrap items-center justify-center gap-x-1">
                    {stock.volumeAvg5d && stock.price ? (
                      <span className="text-slate-400">
                        ({((stock.price * stock.volumeAvg5d * 1000) / 1e8).toFixed(1)}億)
                      </span>
                    ) : null}
                    <span
                      className={
                        passesLiquidityFilter(stock.price, stock.volumeAvg5d) ? 'text-emerald-400' : 'text-rose-400'
                      }
                    >
                      {passesLiquidityFilter(stock.price, stock.volumeAvg5d) ? '雙重達標' : '流動性不足'}
                    </span>
                  </div>
                </div>
              </div>

              {/* Catalyst Description */}
              <div className="p-3.5 rounded-2xl bg-indigo-950/20 border border-indigo-900/50 space-y-1.5">
                <div className="text-[11px] font-bold text-indigo-300 flex items-center gap-1.5">
                  <Sparkles className="w-3.5 h-3.5 text-indigo-400" />
                  <span>全市場動態轉型爆發剖析</span>
                </div>
                <p className="text-xs text-slate-300 leading-relaxed">{stock.catalyst}</p>
              </div>
            </div>
          )}

          {/* Anchors (動態戰術即時進場點：嚴格依 turnaroundTier 與 20MA 位置統一上下半部文案) */}
          {(() => {
            const tier = stock.turnaroundTier;
            const isRightBuy = tier === 'RIGHT_BUY';
            const isLeftProbe = tier === 'LEFT_PROBE';
            const isWatchPool = tier === 'WATCH_POOL' || (!isRightBuy && !isLeftProbe && stock.entryTactic === 'BEARISH_BROKEN');
            const isAboveMa20 = stock.ma20 !== undefined && stock.ma20 > 0 && stock.price >= stock.ma20;
            const computedBias20ma = stock.ma20 && stock.ma20 > 0 ? ((stock.price - stock.ma20) / stock.ma20) * 100 : 0;
            const isWatchOverheated = isWatchPool && computedBias20ma > 10.0;
            const isWatchAboveMa20 = isWatchPool && !isWatchOverheated && isAboveMa20;
            const isWatchBroken = isWatchPool && !isWatchOverheated && !isWatchAboveMa20;

            const badgeClass = isWatchBroken
              ? 'bg-rose-500/20 border-rose-500/50 text-rose-300'
              : isWatchOverheated || isWatchAboveMa20 || isLeftProbe
              ? 'bg-amber-500/20 border-amber-500/50 text-amber-300'
              : 'bg-emerald-500/20 border-emerald-500/50 text-emerald-300';

            const badgeLabel = isWatchOverheated
              ? '⚠️ 正乖離過大・嚴禁追高'
              : isWatchAboveMa20
              ? '⏳ 短線回檔測試中'
              : isWatchBroken
              ? '🚫 破線走弱・觀望嚴禁接刀'
              : isLeftProbe
              ? '🟡 左側試單點（僅限 1/3 倉位）'
              : '🟢 右側正式買點';

            const entryBoxClass = isWatchBroken
              ? 'bg-rose-950/40 border-rose-500/50 text-rose-200'
              : isWatchOverheated || isWatchAboveMa20 || isLeftProbe
              ? 'bg-amber-950/40 border-amber-500/50 text-amber-200'
              : stock.entryTactic === 'BREAKOUT_BUY'
              ? 'bg-rose-950/40 border-rose-500/50 text-rose-200'
              : stock.entryTactic === 'WAIT_PULLBACK'
              ? 'bg-amber-950/40 border-amber-500/50 text-amber-200'
              : 'bg-emerald-950/40 border-emerald-500/50 text-emerald-200';

            const entryTitle = isWatchOverheated
              ? '⚠️ 正乖離過大 (等拉回)'
              : isWatchAboveMa20
              ? '⏳ 短線回檔測試中'
              : isWatchBroken
              ? '🚫 無安全買點 (破線)'
              : isLeftProbe
              ? '🟡 現價附近 1/3 試單'
              : stock.entryTactic === 'BREAKOUT_BUY'
              ? '🎯 突破確認價'
              : stock.entryTactic === 'WAIT_PULLBACK'
              ? '⚠️ 建議回檔價 (5MA)'
              : '⏳ 建議低接價 (5MA/20MA)';

            const defenseTitle = isLeftProbe
              ? '建議防守價 (近5日低/-7%)'
              : isWatchBroken
              ? '建議防守價 (當周低)'
              : '建議防守價 (2×ATR20 / 上限 -8%)';

            const targetTitle = isLeftProbe
              ? '第一目標反壓 (20MA)'
              : isWatchOverheated || isWatchAboveMa20
              ? '下檔支撐價 (20MA)'
              : isWatchBroken
              ? '反彈壓力價 (20MA)'
              : '目標獲利價';

            const resolvedActionNote = isLeftProbe
              ? '雖處 20MA 下方，但今日已止跌且有法人逆勢承接，可 1/3 倉位試單並嚴守近低停損。'
              : stock.entryActionNote;

            return (
              <div className="mt-3.5 p-3.5 rounded-2xl bg-slate-950/90 border border-slate-800/80 space-y-2.5">
                <div className="text-[11px] font-semibold flex flex-wrap items-center justify-between gap-1.5">
                  <div className="flex items-center gap-2">
                    <span className="text-indigo-300 font-bold">💎 價值轉型低階錨定 (盈虧比 1:2)</span>
                    <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold border ${badgeClass}`}>
                      {badgeLabel}
                    </span>
                  </div>
                  <span className="text-slate-500 font-mono text-[10px]">近一年位階 {stock.positionPct}%</span>
                </div>

                <div className="grid grid-cols-3 gap-2 text-center text-xs">
                  <div className={`p-2 rounded-xl border ${entryBoxClass}`}>
                    <div className="text-[10px] font-medium text-slate-300">{entryTitle}</div>
                    <div
                      className={`font-extrabold mt-0.5 ${
                        isWatchBroken
                          ? 'text-rose-400 text-xs sm:text-sm'
                          : isWatchOverheated || isWatchAboveMa20
                          ? 'text-amber-300 text-xs sm:text-sm'
                          : 'text-white text-base'
                      }`}
                    >
                      {isWatchOverheated
                        ? '暫不追高'
                        : isWatchAboveMa20
                        ? '待止穩評估'
                        : isWatchBroken
                        ? '觀望無買點'
                        : `$${(stock.suggestedEntryPrice ?? stock.price).toFixed(1)}`}
                    </div>
                  </div>

                  <div className="p-2 rounded-xl bg-amber-950/40 border border-amber-900/60">
                    <div className="text-[10px] text-amber-400 font-medium">{defenseTitle}</div>
                    <div className="font-extrabold text-base text-amber-300 mt-0.5">
                      ${stock.stopLossPrice.toFixed(1)}
                    </div>
                  </div>

                  <div className="p-2 rounded-xl bg-purple-950/40 border border-purple-900/60">
                    <div className="text-[10px] text-purple-400 font-medium">{targetTitle}</div>
                    <div className="font-extrabold text-base text-purple-300 mt-0.5">
                      $
                      {(
                        (isLeftProbe || isWatchPool) && stock.ma20 !== undefined
                          ? stock.ma20
                          : stock.targetPrice ?? Number((stock.price * 1.35).toFixed(1))
                      ).toFixed(1)}
                    </div>
                  </div>
                </div>

                {(stock.trailingStopLabel || stock.positionSizingHint) && (
                  <div className="text-[11px] text-amber-200/95 bg-amber-950/30 border border-amber-500/30 rounded-xl px-2.5 py-1.5 flex flex-wrap items-center justify-between gap-2">
                    <span>
                      🛡️ {stock.trailingStopLabel || '移動防線'}
                      {stock.positionSizingHint ? `｜${stock.positionSizingHint}` : ''}
                    </span>
                    {stock.trailingStopPrice !== undefined && stock.trailingStopPrice > 0 && (
                      <span className="font-mono font-bold text-amber-300 whitespace-nowrap">
                        硬停損 ${stock.trailingStopPrice.toFixed(1)}
                      </span>
                    )}
                  </div>
                )}

                {resolvedActionNote && (
                  <div className="text-[11px] text-indigo-300/90 bg-indigo-950/30 border border-indigo-900/40 rounded-xl px-2.5 py-1.5 flex items-start gap-1.5">
                    <Sparkles className="w-3.5 h-3.5 text-indigo-400 flex-shrink-0 mt-0.5" />
                    <span>{resolvedActionNote}</span>
                  </div>
                )}
              </div>
            );
          })()}
        </div>

        {/* Action Button & Volume */}
        <div className="mt-4 pt-3 border-t border-slate-800/80 flex flex-wrap items-center justify-between gap-2.5">
          <div className="text-xs text-slate-400 flex items-center gap-2 whitespace-nowrap">
            {stock.volume !== undefined && <span>成交量 {stock.volume.toLocaleString()} 張</span>}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              onClick={() => handleOpenStockDetail(stock.symbol)}
              className="px-2.5 py-1.5 rounded-xl text-xs font-bold bg-indigo-600/20 hover:bg-indigo-600 text-indigo-300 hover:text-white border border-indigo-500/40 flex items-center gap-1 transition cursor-pointer shadow-sm"
              title="查看最近 5 日成交量最大前 5 家券商買賣超金額"
            >
              <Building2 className="w-3.5 h-3.5" />
              <span>主力籌碼</span>
            </button>

            {(() => {
              const inWatchRadar = watchRadarList.some((w) => w.symbol === stock.symbol);
              return (
                <button
                  onClick={() => handleToggleTurnaroundWatchRadar(stock)}
                  className={`px-2.5 py-1.5 rounded-xl text-xs font-semibold flex items-center gap-1 transition cursor-pointer border ${
                    inWatchRadar
                      ? 'bg-cyan-500/20 text-cyan-300 border-cyan-500/50 hover:bg-cyan-500/30'
                      : 'bg-slate-800/80 hover:bg-cyan-950/60 text-cyan-300 border-cyan-500/30'
                  }`}
                  title="加入積極觀察清單，盤中每 5 分鐘自動追蹤回測低接與出量起漲訊號並推播 LINE"
                >
                  <Eye className="w-3.5 h-3.5" />
                  <span>{inWatchRadar ? '觀察中' : '積極觀察'}</span>
                </button>
              );
            })()}

            <button
              onClick={() => handleToggleTurnaroundPortfolio(stock)}
              className={`px-3 py-1.5 rounded-xl text-xs font-semibold flex items-center gap-1.5 transition cursor-pointer ${
                inPortfolio
                  ? 'bg-slate-800 text-indigo-400 border border-indigo-500/30 hover:bg-slate-700'
                  : 'bg-indigo-600 hover:bg-indigo-500 text-white shadow'
              }`}
            >
              {inPortfolio ? (
                <>
                  <Check className="w-3.5 h-3.5" />
                  <span>已在自選</span>
                </>
              ) : (
                <>
                  <Plus className="w-3.5 h-3.5" />
                  <span>加入自選</span>
                </>
              )}
            </button>
          </div>
        </div>
      </div>
    );
  };

  return (
    <div className="min-h-screen bg-slate-950 text-slate-100 flex flex-col font-sans selection:bg-rose-500 selection:text-white">
      {/* ========================================================================= */}
      {/* 1. TOP NAVBAR (Search bar is persistent on all screen sizes, no hidden sm:block) */}
      {/* ========================================================================= */}
      <Navbar
        activeModule={activeModule}
        setActiveModule={setActiveModule}
        searchQuery={searchQuery}
        setSearchQuery={setSearchQuery}
        screenerMatchedCount={
          (screenerData?.totalMatched ?? 0) + (turnaroundData?.totalMatched ?? 0)
        }
        watchlistCount={portfolio.length}
        alertWatchlistCount={alertWatchlistCount}
        onOpenStrategyAudit={handleOpenStrategyAudit}
      />

      {/* Main Content Area */}
      <main className="flex-1 max-w-7xl w-full mx-auto px-3 sm:px-6 lg:px-8 py-5 pb-32 space-y-6">
        {/* Error notification banner if any */}
        {errorMessage && (
          <div className="p-4 rounded-xl bg-amber-500/10 border border-amber-500/30 text-amber-300 flex items-center justify-between text-sm animate-pulse">
            <div className="flex items-center gap-2">
              <AlertTriangle className="w-5 h-5 flex-shrink-0 text-amber-400" />
              <span>{errorMessage}</span>
            </div>
            <button
              onClick={() => setErrorMessage(null)}
              className="text-xs text-slate-400 hover:text-white underline ml-3"
            >
              關閉
            </button>
          </div>
        )}

        {/* ========================================================================= */}
        {/* MODULE 1: 大盤總覽與每日開盤早報                                             */}
        {/* ========================================================================= */}
        {activeModule === 'market' && (
          <div className="space-y-6 animate-fadeIn">
            {/* 1. 三大核心指數卡片 */}
            <div>
              <div className="flex flex-wrap items-center justify-between gap-3 mb-3">
                <div className="flex items-center gap-3">
                  <h2 className="text-base sm:text-lg font-bold text-white flex items-center gap-2">
                    <Activity className="w-5 h-5 text-rose-400" />
                    大盤核心指數
                  </h2>
                  <button
                    onClick={handleRefreshMarket}
                    disabled={isMarketRefreshing}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-slate-900 hover:bg-slate-800 border border-slate-700/80 hover:border-slate-600 text-xs font-semibold text-slate-200 hover:text-white transition disabled:opacity-50 shadow-sm cursor-pointer"
                    title="重新整理指數行情"
                  >
                    <RefreshCw
                      className={`w-3.5 h-3.5 ${
                        isMarketRefreshing ? 'animate-spin text-rose-400' : 'text-slate-400'
                      }`}
                    />
                    <span>{isMarketRefreshing ? '更新中...' : '重新整理'}</span>
                  </button>
                </div>
                <div className="flex items-center gap-2 text-xs text-slate-400">
                  <span className="w-2 h-2 rounded-full bg-emerald-500 animate-ping" />
                  <span>即時連線</span>
                </div>
              </div>

              {isMarketLoading && !marketData ? (
                <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                  {[1, 2, 3].map((i) => (
                    <div
                      key={i}
                      className="h-32 rounded-2xl bg-slate-900 border border-slate-800 animate-pulse p-5"
                    />
                  ))}
                </div>
              ) : (
                <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                  {/* 加權指數 (TAIEX) */}
                  <div className="rounded-2xl bg-gradient-to-b from-slate-900 to-slate-900/80 border border-slate-800 p-5 shadow-sm hover:border-slate-700 transition">
                    <div className="flex items-center justify-between text-xs text-slate-400 mb-1">
                      <span className="font-semibold text-slate-300">加權指數 (TAIEX)</span>
                      <span className="px-1.5 py-0.5 rounded bg-slate-800 text-slate-400">
                        集中市場實報
                      </span>
                    </div>
                    {marketData?.taiex ? (
                      <div>
                        <div className="text-2xl sm:text-3xl font-extrabold text-white tracking-tight mt-1">
                          {marketData.taiex.price.toLocaleString(undefined, {
                            minimumFractionDigits: 2,
                          })}
                        </div>
                        <div className="flex items-center gap-2 mt-2">
                          <span
                            className={`inline-flex items-center text-sm font-bold ${
                              marketData.taiex.change >= 0 ? 'text-rose-400' : 'text-emerald-400'
                            }`}
                          >
                            {marketData.taiex.change >= 0 ? (
                              <ArrowUpRight className="w-4 h-4 mr-0.5" />
                            ) : (
                              <ArrowDownRight className="w-4 h-4 mr-0.5" />
                            )}
                            {marketData.taiex.change > 0 ? '+' : ''}
                            {marketData.taiex.change.toFixed(2)} (
                            {marketData.taiex.changePercent > 0 ? '+' : ''}
                            {marketData.taiex.changePercent.toFixed(2)}%)
                          </span>
                          <span className="text-xs text-slate-500">
                            昨收 {marketData.taiex.prevClose.toFixed(2)}
                          </span>
                        </div>
                        {marketData.taiex.volume ? (
                          <div className="text-xs text-slate-400 mt-2 pt-2 border-t border-slate-800/80 flex justify-between">
                            <span>成交金額</span>
                            <span className="text-slate-300 font-medium">
                              約 {marketData.taiex.volume} 億元
                            </span>
                          </div>
                        ) : null}
                      </div>
                    ) : (
                      <div className="text-sm text-slate-500 py-4">API 連線更新中...</div>
                    )}
                  </div>

                  {/* 櫃買指數 (TPEx) */}
                  <div className="rounded-2xl bg-gradient-to-b from-slate-900 to-slate-900/80 border border-slate-800 p-5 shadow-sm hover:border-slate-700 transition">
                    <div className="flex items-center justify-between text-xs text-slate-400 mb-1">
                      <span className="font-semibold text-slate-300">櫃買指數 (TPEx)</span>
                      <span className="px-1.5 py-0.5 rounded bg-slate-800 text-slate-400">
                        中小型成長股動能
                      </span>
                    </div>
                    {marketData?.tpex ? (
                      <div>
                        <div className="text-2xl sm:text-3xl font-extrabold text-white tracking-tight mt-1">
                          {marketData.tpex.price.toLocaleString(undefined, {
                            minimumFractionDigits: 2,
                          })}
                        </div>
                        <div className="flex items-center gap-2 mt-2">
                          <span
                            className={`inline-flex items-center text-sm font-bold ${
                              marketData.tpex.change >= 0 ? 'text-rose-400' : 'text-emerald-400'
                            }`}
                          >
                            {marketData.tpex.change >= 0 ? (
                              <ArrowUpRight className="w-4 h-4 mr-0.5" />
                            ) : (
                              <ArrowDownRight className="w-4 h-4 mr-0.5" />
                            )}
                            {marketData.tpex.change > 0 ? '+' : ''}
                            {marketData.tpex.change.toFixed(2)} (
                            {marketData.tpex.changePercent > 0 ? '+' : ''}
                            {marketData.tpex.changePercent.toFixed(2)}%)
                          </span>
                          <span className="text-xs text-slate-500">
                            昨收 {marketData.tpex.prevClose.toFixed(2)}
                          </span>
                        </div>
                        <div className="text-xs text-slate-400 mt-2 pt-2 border-t border-slate-800/80 flex justify-between">
                          <span>中小型股動態</span>
                          <span className="text-slate-300 font-medium">
                            {marketData.tpex.changePercent > 0 ? '買盤進駐' : '震盪換手'}
                          </span>
                        </div>
                      </div>
                    ) : (
                      <div className="text-sm text-slate-500 py-4">API 連線更新中...</div>
                    )}
                  </div>

                  {/* 台指期貨全時盤 (WTX&) */}
                  <div className="rounded-2xl bg-gradient-to-b from-slate-900 to-slate-900/80 border border-rose-900/40 p-5 shadow-sm hover:border-rose-700/60 transition relative overflow-hidden">
                    <div className="absolute top-0 right-0 w-24 h-24 bg-rose-500/5 rounded-full blur-2xl" />
                    <div className="flex items-center justify-between text-xs text-slate-400 mb-1">
                      <span className="font-semibold text-slate-300 flex items-center gap-1.5">
                        <span className="w-2 h-2 rounded-full bg-rose-500 animate-pulse" />
                        台指期全時盤 (WTX&)
                      </span>
                      <span className="px-1.5 py-0.5 rounded bg-rose-500/10 border border-rose-500/20 text-rose-400 font-mono text-[10px]">
                        日夜盤連續撮合
                      </span>
                    </div>
                    {marketData?.wtx ? (
                      <div>
                        <div className="text-2xl sm:text-3xl font-extrabold text-white tracking-tight mt-1">
                          {marketData.wtx.price.toLocaleString(undefined, {
                            minimumFractionDigits: 0,
                          })}
                        </div>
                        <div className="flex items-center gap-2 mt-2">
                          <span
                            className={`inline-flex items-center text-sm font-bold ${
                              marketData.wtx.change >= 0 ? 'text-rose-400' : 'text-emerald-400'
                            }`}
                          >
                            {marketData.wtx.change >= 0 ? (
                              <ArrowUpRight className="w-4 h-4 mr-0.5" />
                            ) : (
                              <ArrowDownRight className="w-4 h-4 mr-0.5" />
                            )}
                            {marketData.wtx.change > 0 ? '+' : ''}
                            {marketData.wtx.change} ({marketData.wtx.changePercent > 0 ? '+' : ''}
                            {marketData.wtx.changePercent.toFixed(2)}%)
                          </span>
                          <span className="text-xs text-slate-500">
                            昨收 {marketData.wtx.prevClose}
                          </span>
                        </div>
                        <div className="text-xs text-slate-400 mt-2 pt-2 border-t border-slate-800/80 flex justify-between">
                          <span>期現貨價差</span>
                          <span className="text-slate-300 font-mono font-medium">
                            {marketData.taiex
                              ? `${marketData.wtx.price - marketData.taiex.price >= 0 ? '+' : ''}${(
                                  marketData.wtx.price - marketData.taiex.price
                                ).toFixed(0)} 點`
                              : '--'}
                          </span>
                        </div>
                      </div>
                    ) : (
                      <div className="text-sm text-slate-500 py-4">讀取中或非開盤時段</div>
                    )}
                  </div>
                </div>
              )}
            </div>

            {/* 1.5 微台指 (TMF) 關鍵價位與順勢作戰雷達 (v5.7.0 取代原上市漲跌家數卡片) */}
            <div className="rounded-2xl bg-slate-900 border border-slate-800 p-4 sm:p-5 space-y-3.5 shadow-sm">
              {/* 頂部橫條：標題 + 即時報價 + 日K大方向徽章 + 60分K量能比/ATR + 手動檢查/測試推播按鈕 */}
              <div className="flex flex-wrap items-center justify-between gap-2.5">
                <div className="flex flex-wrap items-center gap-2">
                  <Zap className="w-4 h-4 text-amber-400 flex-shrink-0" />
                  <h3 className="text-sm sm:text-base font-bold text-white">
                    微台指 (TMF) 關鍵價位與順勢作戰雷達
                  </h3>
                  {futuresRadar && (() => {
                    const dirCls =
                      futuresRadar.dailyDirection === 'SHORT'
                        ? 'bg-emerald-500/15 border-emerald-500/40 text-emerald-300'
                        : futuresRadar.dailyDirection === 'LONG'
                        ? 'bg-rose-500/15 border-rose-500/40 text-rose-300'
                        : 'bg-slate-800 border-slate-700 text-slate-300';
                    const dirShort =
                      futuresRadar.dailyDirection === 'SHORT'
                        ? '🔴 日K偏空'
                        : futuresRadar.dailyDirection === 'LONG'
                        ? '🟢 日K偏多'
                        : '⚪ 盤整雙向';
                    return (
                      <span
                        className={`px-2 py-0.5 rounded-md border text-[11px] font-bold ${dirCls}`}
                        title={futuresRadar.dailyDirectionNote}
                      >
                        {dirShort}
                      </span>
                    );
                  })()}
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  {futuresRadar && futuresRadar.price > 0 && (
                    <div className="flex items-center gap-2 px-2.5 py-1 rounded-lg bg-slate-950/90 border border-slate-800 font-mono text-xs">
                      <span className="text-slate-400 text-[11px]">{futuresRadar.symbol}</span>
                      <span className="text-white font-black">
                        {Math.round(futuresRadar.price).toLocaleString()}
                      </span>
                      <span
                        className={`font-bold ${
                          futuresRadar.change >= 0 ? 'text-rose-400' : 'text-emerald-400'
                        }`}
                      >
                        {futuresRadar.change > 0 ? '+' : ''}
                        {Math.round(futuresRadar.change)} ({futuresRadar.changePercent > 0 ? '+' : ''}
                        {futuresRadar.changePercent.toFixed(2)}%)
                      </span>
                    </div>
                  )}

                  {futuresRadar && (
                    <div className="flex items-center gap-1.5 text-[11px] font-mono text-slate-300 bg-slate-950/70 border border-slate-800/80 rounded-lg px-2 py-1">
                      <span className="text-slate-400">60分K量比</span>
                      <span className="font-bold text-amber-300">
                        {futuresRadar.indicators60m.volRatio !== null
                          ? `${futuresRadar.indicators60m.volRatio.toFixed(2)}x`
                          : '降級'}
                      </span>
                      <span className="text-slate-600">｜</span>
                      <span className="text-slate-400">ATR14</span>
                      <span className="font-bold text-cyan-300">
                        {futuresRadar.indicators60m.atr14 !== null
                          ? `${Math.round(futuresRadar.indicators60m.atr14)}點`
                          : '預設120點'}
                      </span>
                    </div>
                  )}

                  <button
                    onClick={handleTestFuturesNotify}
                    disabled={isFuturesNotifyTesting}
                    className="px-2.5 py-1.5 rounded-lg bg-amber-500/15 hover:bg-amber-500/25 border border-amber-500/40 text-amber-300 text-xs font-bold transition-all flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                    title="立即依目前微台指現價與最近關鍵位產出作戰卡並推播至 Telegram"
                  >
                    <RefreshCw
                      className={`w-3.5 h-3.5 ${isFuturesNotifyTesting ? 'animate-spin' : ''}`}
                    />
                    <span>{isFuturesNotifyTesting ? '檢查推播中...' : '手動檢查／測試推播'}</span>
                  </button>
                </div>
              </div>

              {futuresNotifyFeedback && (
                <div
                  className={`px-3 py-2 rounded-xl border text-xs font-semibold flex items-center justify-between gap-2 ${
                    futuresNotifyFeedback.type === 'success'
                      ? 'bg-emerald-500/15 border-emerald-500/40 text-emerald-200'
                      : futuresNotifyFeedback.type === 'error'
                      ? 'bg-rose-500/15 border-rose-500/40 text-rose-200'
                      : 'bg-slate-800/80 border-slate-700 text-slate-200'
                  }`}
                >
                  <span>{futuresNotifyFeedback.text}</span>
                  <button
                    onClick={() => setFuturesNotifyFeedback(null)}
                    className="text-slate-400 hover:text-white cursor-pointer"
                    aria-label="關閉訊息"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                </div>
              )}

              {isFuturesRadarLoading && !futuresRadar ? (
                <div className="py-6 text-center text-xs text-slate-400">
                  正在載入微台指日 K 關鍵價位與 60 分 K 技術結構...
                </div>
              ) : futuresRadar ? (
                <>
                  {/* 左右兩欄：上方關鍵壓力位（空方觀察區） / 下方關鍵支撐位（多方觀察區） */}
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-0.5">
                    {/* 左欄：上方關鍵壓力位（空方觀察區） */}
                    <div className="p-3 rounded-xl bg-slate-950/75 border border-slate-800/80 space-y-2.5">
                      <div className="flex items-center justify-between text-[11px] font-bold text-rose-300 border-b border-slate-800/70 pb-1.5">
                        <span>🔺 上方關鍵壓力位（空方觀察區）</span>
                        <span className="font-mono text-slate-500 font-normal">每點 NT$10</span>
                      </div>
                      {futuresRadar.nearestResistances.length > 0 ? (
                        <div className="space-y-2">
                          {futuresRadar.nearestResistances.map((lvl) => {
                            const card = lvl.battleCard;
                            const isInBand = lvl.absDistancePts <= futuresRadar.triggerBandPts;
                            return (
                              <div
                                key={`res-${lvl.key}`}
                                className={`p-2.5 rounded-lg border space-y-1.5 ${
                                  isInBand
                                    ? 'bg-rose-950/35 border-rose-500/50'
                                    : 'bg-slate-900/70 border-slate-800/80'
                                }`}
                              >
                                <div className="flex items-center justify-between gap-2 text-xs">
                                  <div className="flex items-center gap-1.5 min-w-0">
                                    <span className="text-slate-100 font-bold truncate">
                                      {lvl.name}
                                    </span>
                                    {isInBand && (
                                      <span className="px-1.5 py-0.5 rounded bg-rose-500/20 text-rose-300 text-[10px] font-bold flex-shrink-0">
                                        警戒帶內
                                      </span>
                                    )}
                                  </div>
                                  <div className="flex items-center gap-2 font-mono flex-shrink-0">
                                    <span className="text-white font-black">
                                      {Math.round(lvl.price).toLocaleString()}
                                    </span>
                                    <span className="text-[11px] text-rose-400 font-bold">
                                      +{Math.round(lvl.absDistancePts)}點
                                    </span>
                                  </div>
                                </div>
                                <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-[11px] font-mono text-slate-300">
                                  <span>
                                    空方開倉區{' '}
                                    <strong className="text-amber-300">{card.entryZoneText}</strong>
                                  </span>
                                  <span>
                                    硬停損{' '}
                                    <strong className="text-rose-300">
                                      {card.stopLossPrice.toLocaleString()}
                                    </strong>{' '}
                                    <span className="text-slate-400">
                                      (1口約 NT${card.riskPerLotTwd.toLocaleString()})
                                    </span>
                                  </span>
                                </div>
                                <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-400">
                                  <span>{card.actionLabel}</span>
                                  <span className="font-mono text-emerald-300/90">
                                    1.2R 目標 {card.target1Price.toLocaleString()}
                                  </span>
                                </div>
                                {card.volatilityNote && (
                                  <div className="text-[10px] text-amber-300 font-semibold">
                                    {card.volatilityNote}
                                  </div>
                                )}
                              </div>
                            );
                          })}
                        </div>
                      ) : (
                        <div className="text-xs text-slate-500 py-3 text-center">
                          目前無上方關鍵壓力位資料
                        </div>
                      )}
                    </div>

                    {/* 右欄：下方關鍵支撐位（多方觀察區） */}
                    <div className="p-3 rounded-xl bg-slate-950/75 border border-slate-800/80 space-y-2.5">
                      <div className="flex items-center justify-between text-[11px] font-bold text-emerald-300 border-b border-slate-800/70 pb-1.5">
                        <span>🔻 下方關鍵支撐位（多方觀察區）</span>
                        <span className="font-mono text-slate-500 font-normal">每點 NT$10</span>
                      </div>
                      {futuresRadar.nearestSupports.length > 0 ? (
                        <div className="space-y-2">
                          {futuresRadar.nearestSupports.map((lvl) => {
                            const card = lvl.battleCard;
                            const isInBand = lvl.absDistancePts <= futuresRadar.triggerBandPts;
                            return (
                              <div
                                key={`sup-${lvl.key}`}
                                className={`p-2.5 rounded-lg border space-y-1.5 ${
                                  isInBand
                                    ? 'bg-emerald-950/35 border-emerald-500/50'
                                    : 'bg-slate-900/70 border-slate-800/80'
                                }`}
                              >
                                <div className="flex items-center justify-between gap-2 text-xs">
                                  <div className="flex items-center gap-1.5 min-w-0">
                                    <span className="text-slate-100 font-bold truncate">
                                      {lvl.name}
                                    </span>
                                    {isInBand && (
                                      <span className="px-1.5 py-0.5 rounded bg-emerald-500/20 text-emerald-300 text-[10px] font-bold flex-shrink-0">
                                        警戒帶內
                                      </span>
                                    )}
                                  </div>
                                  <div className="flex items-center gap-2 font-mono flex-shrink-0">
                                    <span className="text-white font-black">
                                      {Math.round(lvl.price).toLocaleString()}
                                    </span>
                                    <span className="text-[11px] text-emerald-400 font-bold">
                                      -{Math.round(lvl.absDistancePts)}點
                                    </span>
                                  </div>
                                </div>
                                <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-[11px] font-mono text-slate-300">
                                  <span>
                                    多方開倉區{' '}
                                    <strong className="text-amber-300">{card.entryZoneText}</strong>
                                  </span>
                                  <span>
                                    硬停損{' '}
                                    <strong className="text-rose-300">
                                      {card.stopLossPrice.toLocaleString()}
                                    </strong>{' '}
                                    <span className="text-slate-400">
                                      (1口約 NT${card.riskPerLotTwd.toLocaleString()})
                                    </span>
                                  </span>
                                </div>
                                <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-400">
                                  <span>{card.actionLabel}</span>
                                  <span className="font-mono text-rose-300/90">
                                    1.2R 目標 {card.target1Price.toLocaleString()}
                                  </span>
                                </div>
                                {card.volatilityNote && (
                                  <div className="text-[10px] text-amber-300 font-semibold">
                                    {card.volatilityNote}
                                  </div>
                                )}
                              </div>
                            );
                          })}
                        </div>
                      ) : (
                        <div className="text-xs text-slate-500 py-3 text-center">
                          目前無下方關鍵支撐位資料
                        </div>
                      )}
                    </div>
                  </div>

                  {/* 底部單行監控狀態列 */}
                  <div className="flex flex-wrap items-center justify-between gap-2 pt-1 border-t border-slate-800/70 text-[11px]">
                    <div className="flex flex-wrap items-center gap-2">
                      <span
                        className={`px-2 py-0.5 rounded-md font-semibold ${
                          futuresRadar.tradingWindow.isActive
                            ? 'bg-emerald-500/15 text-emerald-300 border border-emerald-500/35'
                            : futuresRadar.tradingWindow.isMutedZone
                            ? 'bg-amber-500/15 text-amber-300 border border-amber-500/35'
                            : 'bg-slate-800 text-slate-400 border border-slate-700'
                        }`}
                      >
                        {futuresRadar.tradingWindow.label}
                      </span>
                      <span className="text-slate-400 font-mono">
                        警戒帶 ±{futuresRadar.triggerBandPts} 點｜日K 20MA{' '}
                        {futuresRadar.dailyLevels.ma20 > 0
                          ? Math.round(futuresRadar.dailyLevels.ma20).toLocaleString()
                          : '—'}
                      </span>
                    </div>
                    <span className="text-[10px] text-slate-500 font-mono">
                      {futuresRadar.priceSource}・每 5 分鐘監控（日盤 09:05–13:35 / 夜盤 15:00–23:30）
                    </span>
                  </div>
                </>
              ) : (
                <div className="py-5 text-center text-xs text-slate-500">
                  暫無微台指雷達資料，請點擊重新整理。
                </div>
              )}
            </div>

            {/* 2. 美股四大指標橫幅 */}
            <div className="rounded-2xl bg-slate-900 border border-slate-800 p-4">
              <div className="text-xs font-semibold text-slate-400 mb-3 flex items-center justify-between">
                <span className="flex items-center gap-2">
                  <Globe2 className="w-4 h-4 text-indigo-400" />
                  美股四大指標
                </span>
                <span className="text-[11px] text-slate-500">即時連線</span>
              </div>
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                {/* 費半 */}
                <div className="bg-slate-950/70 p-3.5 rounded-xl border border-slate-800/80">
                  <div className="text-xs text-slate-400 font-medium">費城半導體 (^SOX)</div>
                  {marketData?.usIndices.sox ? (
                    <div className="mt-1">
                      <div className="text-base font-bold text-white">
                        {marketData.usIndices.sox.price.toFixed(2)}
                      </div>
                      <div
                        className={`text-xs font-semibold flex items-center gap-1 ${
                          marketData.usIndices.sox.changePercent >= 0
                            ? 'text-rose-400'
                            : 'text-emerald-400'
                        }`}
                      >
                        {marketData.usIndices.sox.change >= 0 ? '+' : ''}
                        {marketData.usIndices.sox.change.toFixed(2)} (
                        {marketData.usIndices.sox.changePercent > 0 ? '+' : ''}
                        {marketData.usIndices.sox.changePercent.toFixed(2)}%)
                      </div>
                      <div className="text-[10px] text-slate-500 mt-0.5">
                        昨收 {marketData.usIndices.sox.prevClose.toFixed(2)}
                      </div>
                    </div>
                  ) : (
                    <div className="text-xs text-slate-500 mt-1">連線中...</div>
                  )}
                </div>

                {/* 台積電 ADR */}
                <div className="bg-slate-950/70 p-3.5 rounded-xl border border-slate-800/80">
                  <div className="text-xs text-slate-400 font-medium">台積電 ADR (TSM)</div>
                  {marketData?.usIndices.tsm ? (
                    <div className="mt-1">
                      <div className="text-base font-bold text-white">
                        ${marketData.usIndices.tsm.price.toFixed(2)}
                      </div>
                      <div
                        className={`text-xs font-semibold flex items-center gap-1 ${
                          marketData.usIndices.tsm.changePercent >= 0
                            ? 'text-rose-400'
                            : 'text-emerald-400'
                        }`}
                      >
                        {marketData.usIndices.tsm.change >= 0 ? '+' : ''}
                        {marketData.usIndices.tsm.change.toFixed(2)} (
                        {marketData.usIndices.tsm.changePercent > 0 ? '+' : ''}
                        {marketData.usIndices.tsm.changePercent.toFixed(2)}%)
                      </div>
                      <div className="text-[10px] text-slate-500 mt-0.5">
                        昨收 ${marketData.usIndices.tsm.prevClose.toFixed(2)}
                      </div>
                    </div>
                  ) : (
                    <div className="text-xs text-slate-500 mt-1">連線中...</div>
                  )}
                </div>

                {/* 那斯達克 */}
                <div className="bg-slate-950/70 p-3.5 rounded-xl border border-slate-800/80">
                  <div className="text-xs text-slate-400 font-medium">那斯達克 (^IXIC)</div>
                  {marketData?.usIndices.nasdaq ? (
                    <div className="mt-1">
                      <div className="text-base font-bold text-white">
                        {marketData.usIndices.nasdaq.price.toFixed(2)}
                      </div>
                      <div
                        className={`text-xs font-semibold flex items-center gap-1 ${
                          marketData.usIndices.nasdaq.changePercent >= 0
                            ? 'text-rose-400'
                            : 'text-emerald-400'
                        }`}
                      >
                        {marketData.usIndices.nasdaq.change >= 0 ? '+' : ''}
                        {marketData.usIndices.nasdaq.change.toFixed(2)} (
                        {marketData.usIndices.nasdaq.changePercent > 0 ? '+' : ''}
                        {marketData.usIndices.nasdaq.changePercent.toFixed(2)}%)
                      </div>
                      <div className="text-[10px] text-slate-500 mt-0.5">
                        昨收 {marketData.usIndices.nasdaq.prevClose.toFixed(2)}
                      </div>
                    </div>
                  ) : (
                    <div className="text-xs text-slate-500 mt-1">連線中...</div>
                  )}
                </div>

                {/* 道瓊 */}
                <div className="bg-slate-950/70 p-3.5 rounded-xl border border-slate-800/80">
                  <div className="text-xs text-slate-400 font-medium">道瓊工業 (^DJI)</div>
                  {marketData?.usIndices.dow ? (
                    <div className="mt-1">
                      <div className="text-base font-bold text-white">
                        {marketData.usIndices.dow.price.toFixed(2)}
                      </div>
                      <div
                        className={`text-xs font-semibold flex items-center gap-1 ${
                          marketData.usIndices.dow.changePercent >= 0
                            ? 'text-rose-400'
                            : 'text-emerald-400'
                        }`}
                      >
                        {marketData.usIndices.dow.change >= 0 ? '+' : ''}
                        {marketData.usIndices.dow.change.toFixed(2)} (
                        {marketData.usIndices.dow.changePercent > 0 ? '+' : ''}
                        {marketData.usIndices.dow.changePercent.toFixed(2)}%)
                      </div>
                      <div className="text-[10px] text-slate-500 mt-0.5">
                        昨收 {marketData.usIndices.dow.prevClose.toFixed(2)}
                      </div>
                    </div>
                  ) : (
                    <div className="text-xs text-slate-500 mt-1">連線中...</div>
                  )}
                </div>
              </div>
            </div>

            {/* 3. 升級版每日深度操盤早報 (Gemini 2.5 Pro 旗艦推理 + 手動觸發機制 + 當日持久快取) */}
            <div className="rounded-3xl bg-gradient-to-br from-slate-900 via-slate-900 to-slate-950 border border-slate-800 shadow-2xl p-5 sm:p-7 relative overflow-hidden">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pb-4 border-b border-slate-800/80">
                <div className="flex items-center gap-3">
                  <div className="w-12 h-12 rounded-2xl bg-gradient-to-br from-amber-500/20 to-rose-500/20 border border-amber-500/30 flex items-center justify-center">
                    <SunMedium className="w-6 h-6 text-amber-400" />
                  </div>
                  <div>
                    <div className="flex flex-wrap items-center gap-2">
                      <h3 className="text-lg font-bold text-white">每日操盤早報</h3>
                      {morningBriefing?.isGenerated && morningBriefing.markdown ? (
                        <span className="text-[11px] px-2.5 py-0.5 rounded-full bg-emerald-500/15 border border-emerald-500/40 text-emerald-300 font-semibold flex items-center gap-1.5">
                          <span className="w-1.5 h-1.5 rounded-full bg-emerald-400"></span>
                          ✅ 08:55 今日開盤定稿
                        </span>
                      ) : (
                        <span className="text-[11px] px-2.5 py-0.5 rounded-full bg-amber-500/15 border border-amber-500/40 text-amber-300 font-semibold flex items-center gap-1.5">
                          ⏳ 每日 08:55 開盤定稿
                        </span>
                      )}
                      <span className="text-[11px] px-2.5 py-0.5 rounded-full bg-indigo-500/10 border border-indigo-500/30 text-indigo-300 font-mono flex items-center gap-1">
                        <Sparkles className="w-3 h-3 text-indigo-400" />
                        {morningBriefing?.model && morningBriefing.isGenerated !== false
                          ? morningBriefing.model
                          : 'AI 操盤推理'}
                      </span>
                    </div>
                    <p className="text-xs text-slate-400 mt-0.5">
                      國際盤勢、08:45 台指期開盤與三大法人籌碼推演
                    </p>
                  </div>
                </div>

                <div className="flex items-center gap-2">
                  <button
                    onClick={() => loadBriefing(true, true)}
                    disabled={isBriefingGenerating}
                    className="px-2.5 py-1.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 text-xs font-medium flex items-center gap-1.5 transition disabled:opacity-50 cursor-pointer shadow-sm"
                    title="重新生成早報"
                  >
                    <RefreshCw
                      className={`w-3.5 h-3.5 ${
                        isBriefingGenerating ? 'animate-spin text-amber-400' : 'text-slate-400'
                      }`}
                    />
                    <span>{isBriefingGenerating ? '推演中...' : '手動刷新'}</span>
                  </button>

                  <button
                    onClick={() => setIsBriefingExpanded((prev) => !prev)}
                    className="p-1.5 rounded-xl bg-slate-800 text-slate-400 hover:text-white transition cursor-pointer"
                    title={isBriefingExpanded ? '收合早報' : '展開早報'}
                  >
                    {isBriefingExpanded ? (
                      <ChevronUp className="w-4 h-4" />
                    ) : (
                      <ChevronDown className="w-4 h-4" />
                    )}
                  </button>
                </div>
              </div>

              {isBriefingLoading && !morningBriefing ? (
                <div className="py-8 space-y-3">
                  <div className="h-6 w-3/4 bg-slate-800/80 rounded animate-pulse" />
                  <div className="h-4 w-full bg-slate-800/60 rounded animate-pulse" />
                  <div className="h-4 w-5/6 bg-slate-800/60 rounded animate-pulse" />
                  <div className="h-24 w-full bg-slate-800/40 rounded-xl animate-pulse mt-4" />
                </div>
              ) : isBriefingGenerating ? (
                <div className="mt-5 p-8 rounded-2xl bg-slate-950/90 border border-indigo-500/30 flex flex-col items-center justify-center text-center space-y-4 shadow-2xl">
                  <div className="relative">
                    <div className="w-16 h-16 rounded-2xl bg-gradient-to-tr from-indigo-600 via-rose-500 to-amber-500 animate-spin flex items-center justify-center p-1">
                      <div className="w-full h-full bg-slate-950 rounded-xl flex items-center justify-center">
                        <Sparkles className="w-7 h-7 text-amber-400 animate-pulse" />
                      </div>
                    </div>
                    <span className="absolute -top-1 -right-1 flex h-4 w-4">
                      <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-rose-400 opacity-75"></span>
                      <span className="relative inline-flex rounded-full h-4 w-4 bg-rose-500"></span>
                    </span>
                  </div>
                  <div>
                    <h4 className="text-base sm:text-lg font-bold text-white flex items-center justify-center gap-2">
                      <Sparkles className="w-5 h-5 text-amber-400" />
                      操盤早報推演中...
                    </h4>
                    <p className="text-xs sm:text-sm text-slate-400 mt-1 max-w-md">
                      正在整合昨夜美股、台積電 ADR、08:45 台指期開盤點位與法人籌碼動向...
                    </p>
                  </div>
                  <div className="w-48 h-1.5 bg-slate-800 rounded-full overflow-hidden">
                    <div className="h-full bg-gradient-to-r from-amber-500 via-rose-500 to-indigo-500 w-full animate-pulse" />
                  </div>
                </div>
              ) : (!morningBriefing || morningBriefing.isGenerated === false || !morningBriefing.markdown) ? (
                <div className="mt-5 p-6 sm:p-8 rounded-2xl bg-gradient-to-br from-amber-950/20 via-slate-950 to-slate-900 border border-amber-500/30 text-center flex flex-col items-center justify-center shadow-inner">
                  <div className="w-14 h-14 rounded-2xl bg-gradient-to-br from-amber-500/20 to-rose-500/20 border border-amber-500/30 flex items-center justify-center text-2xl mb-3 shadow-md">
                    ☕
                  </div>
                  <h4 className="text-lg sm:text-xl font-bold text-white tracking-wide">
                    ⏳ 今日早報預計於 08:55 自動產出定稿
                  </h4>
                  <p className="text-xs sm:text-sm text-slate-400 mt-2 max-w-md leading-relaxed">
                    每個交易日 08:55 依據國際盤勢與 08:45 台指期開盤自動定稿，亦可點擊下方按鈕手動生成。
                  </p>
                  <button
                    onClick={() => loadBriefing(true, true)}
                    disabled={isBriefingGenerating}
                    className="mt-5 px-6 py-3 rounded-2xl bg-gradient-to-r from-amber-500 via-rose-500 to-indigo-600 hover:from-amber-400 hover:via-rose-400 hover:to-indigo-500 text-white font-bold text-sm sm:text-base shadow-lg shadow-rose-950/60 hover:shadow-rose-900/80 transition-all flex items-center gap-2.5 transform active:scale-95 cursor-pointer disabled:opacity-50"
                  >
                    <Sparkles className="w-5 h-5 text-amber-200" />
                    <span>⚡ 立即產出操盤戰報</span>
                  </button>
                </div>
              ) : morningBriefing && isBriefingExpanded ? (
                <div className="mt-5 p-5 rounded-2xl bg-slate-950/80 border border-slate-800/90 shadow-inner">
                  <MarkdownRenderer content={morningBriefing.markdown} />
                  <div className="mt-4 pt-3 border-t border-slate-800/80 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-2 text-[11px] text-slate-500">
                    <span className="flex items-center gap-1.5 text-emerald-400/90 font-medium">
                      <span className="w-1.5 h-1.5 rounded-full bg-emerald-400" />
                      ✅ 08:55 今日開盤定稿（已鎖定）
                    </span>
                    <button
                      onClick={() => loadBriefing(true, true)}
                      disabled={isBriefingGenerating}
                      className="px-2.5 py-1 rounded-lg bg-slate-900 hover:bg-slate-800 text-indigo-300 hover:text-white border border-indigo-500/30 text-[11px] font-medium flex items-center gap-1.5 transition disabled:opacity-50 cursor-pointer"
                      title="強制重新呼叫 Gemini 2.5 Pro 重整並更新雲端定稿 (?force=true)"
                    >
                      <RefreshCw
                        className={`w-3 h-3 ${isBriefingGenerating ? 'animate-spin text-amber-400' : ''}`}
                      />
                      <span>{isBriefingGenerating ? '深度推演中...' : '🔄 手動刷新'}</span>
                    </button>
                  </div>
                </div>
              ) : null}
            </div>
          </div>
        )}

        {/* ========================================================================= */}
        {/* MODULE 2: 波段股票篩選器                                                   */}
        {/* ========================================================================= */}
        {activeModule === 'screener' && (
          <div className="space-y-6 animate-fadeIn">

            {/* 雙軌時間自動切換頂部醒目標示 */}
            {(() => {
              const activeMode =
                strategyMode === 'momentum'
                  ? screenerData?.mode
                  : turnaroundData?.mode || screenerData?.mode;
              const activeUpdated =
                strategyMode === 'momentum'
                  ? screenerData?.lastUpdated
                  : turnaroundData?.lastUpdated || screenerData?.lastUpdated;

              return (
                <div
                  className={`p-4 sm:p-5 rounded-3xl border flex flex-col md:flex-row items-start md:items-center justify-between gap-4 transition-all shadow-xl ${
                    activeMode === 'intraday'
                      ? 'bg-gradient-to-r from-emerald-950/80 via-slate-900 to-emerald-950/60 border-emerald-500/60 shadow-emerald-950/30'
                      : 'bg-gradient-to-r from-blue-950/80 via-slate-900 to-indigo-950/60 border-blue-500/60 shadow-blue-950/30'
                  }`}
                >
                  <div className="flex items-start sm:items-center gap-3.5">
                    <div
                      className={`w-11 h-11 rounded-2xl flex items-center justify-center flex-shrink-0 shadow-inner ${
                        activeMode === 'intraday'
                          ? 'bg-emerald-500/20 border border-emerald-500/50 text-emerald-400'
                          : 'bg-blue-500/20 border border-blue-500/50 text-blue-400'
                      }`}
                    >
                      <Activity
                        className={`w-6 h-6 ${
                          activeMode === 'intraday' ? 'animate-pulse text-emerald-400' : ''
                        }`}
                      />
                    </div>

                    <div>
                      <div className="flex flex-wrap items-center gap-2">
                        <h3 className="text-base sm:text-lg font-black text-white tracking-tight">
                          {activeMode === 'intraday' ? '🟢 盤中即時監控' : '🔵 盤後籌碼結算'}
                        </h3>
                        <span
                          className={`text-[11px] font-mono px-2.5 py-0.5 rounded-full border font-semibold ${
                            activeMode === 'intraday'
                              ? 'bg-emerald-500/15 border-emerald-500/40 text-emerald-300'
                              : 'bg-blue-500/15 border-blue-500/40 text-blue-300'
                          }`}
                        >
                          {activeMode === 'intraday' ? '09:00~13:30 盤中撮合' : '15:30後 盤後結算'}
                        </span>
                      </div>
                      <p className="text-xs text-slate-300 mt-1 leading-relaxed">
                        {activeMode === 'intraday'
                          ? '即時追蹤盤中量能與均線突破攻擊訊號。'
                          : '結算三大法人買賣超與最新收盤價，精選波段強勢標的。'}
                      </p>
                    </div>
                  </div>

                  <div className="flex items-center gap-2.5 w-full md:w-auto justify-between md:justify-end border-t md:border-t-0 pt-3 md:pt-0 border-slate-800">
                    {activeUpdated && (
                      <div className="text-left md:text-right">
                        <div className="text-[10px] text-slate-400">更新時間</div>
                        <div className="text-xs font-mono font-bold text-slate-200">
                          {activeUpdated}
                        </div>
                      </div>
                    )}

                    <button
                      onClick={handleForceRefresh}
                      disabled={isRefreshing}
                      className={`px-3.5 py-2 rounded-xl text-xs font-bold flex items-center gap-1.5 transition disabled:opacity-50 cursor-pointer ${
                        activeMode === 'intraday'
                          ? 'bg-emerald-600 hover:bg-emerald-500 text-white shadow-lg shadow-emerald-900/40'
                          : 'bg-blue-600 hover:bg-blue-500 text-white shadow-lg shadow-blue-900/40'
                      }`}
                      title="重新整理行情"
                    >
                      <RefreshCw className={`w-3.5 h-3.5 ${isRefreshing ? 'animate-spin' : ''}`} />
                      <span>{isRefreshing ? '更新中...' : '重新整理'}</span>
                    </button>
                  </div>
                </div>
              );
            })()}

            {/* Top Strategy Mode Switcher Tabs */}
            <div className="flex flex-col lg:flex-row items-center justify-between gap-3 p-2 rounded-2xl bg-slate-900 border border-slate-800">
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 w-full lg:w-auto">
                <button
                  onClick={() => setStrategyMode('momentum')}
                  className={`flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl text-sm font-bold transition-all cursor-pointer ${
                    strategyMode === 'momentum'
                      ? 'bg-gradient-to-r from-rose-600 to-rose-700 text-white shadow-lg shadow-rose-900/30'
                      : 'text-slate-400 hover:text-white bg-slate-950/50 hover:bg-slate-800'
                  }`}
                >
                  <Flame className="w-4 h-4 text-rose-300" />
                  <span>強勢動能突破選股</span>
                  {screenerData && screenerData.totalMatched > 0 && (
                    <span className="px-1.5 py-0.2 rounded-full bg-rose-500 text-white text-xs font-bold">
                      {screenerData.totalMatched}
                    </span>
                  )}
                </button>

                <button
                  onClick={() => setStrategyMode('turnaround')}
                  className={`flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl text-sm font-bold transition-all cursor-pointer ${
                    strategyMode === 'turnaround'
                      ? 'bg-gradient-to-r from-indigo-600 to-indigo-700 text-white shadow-lg shadow-indigo-900/30'
                      : 'text-slate-400 hover:text-white bg-slate-950/50 hover:bg-slate-800'
                  }`}
                >
                  <Compass className="w-4 h-4 text-indigo-300" />
                  <span>低基期價值轉型選股</span>
                  {turnaroundData && turnaroundData.totalMatched > 0 && (
                    <span className="px-1.5 py-0.2 rounded-full bg-indigo-500 text-white text-xs font-bold">
                      {turnaroundData.totalMatched}
                    </span>
                  )}
                </button>

                <button
                  onClick={() => setStrategyMode('watch_radar')}
                  className={`flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl text-sm font-bold transition-all cursor-pointer ${
                    strategyMode === 'watch_radar'
                      ? 'bg-gradient-to-r from-cyan-600 to-teal-700 text-white shadow-lg shadow-cyan-900/30'
                      : 'text-slate-300 hover:text-white bg-slate-950/50 hover:bg-slate-800 border border-cyan-500/20'
                  }`}
                >
                  <Eye className="w-4 h-4 text-cyan-300" />
                  <span>👁️ 積極觀察中</span>
                  <span
                    className={`px-1.5 py-0.2 rounded-full text-xs font-bold ${
                      strategyMode === 'watch_radar'
                        ? 'bg-cyan-400/25 text-white'
                        : 'bg-cyan-500/20 text-cyan-300'
                    }`}
                  >
                    {watchRadarList.length}
                  </span>
                </button>
              </div>

              <div className="text-xs text-slate-400 px-3 py-1 flex items-center gap-2">
                <span className="w-2 h-2 rounded-full bg-emerald-400" />
                <span>
                  {strategyMode === 'watch_radar'
                    ? '09:05~13:25 每 5 分鐘自動巡檢進場訊號並推播 LINE'
                    : '排除低波動存股，鎖定動能突破與產業白名單'}
                </span>
              </div>
            </div>

            {/* 產業屬性與客觀量化波動度雙重過濾機制（積極觀察分頁時隱藏以保持精簡） */}
            {strategyMode !== 'watch_radar' && (
            <>
            <div className="p-3.5 sm:p-4 rounded-2xl bg-slate-900/80 border border-slate-800 shadow-sm space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800/60 pb-2">
                <div className="flex items-center gap-2">
                  <ShieldCheck className="w-4 h-4 text-rose-400 flex-shrink-0" />
                  <span className="text-xs sm:text-sm font-bold text-white">選股防護與產業</span>
                  <span className="text-[10px] px-1.5 py-0.5 rounded bg-slate-800 text-slate-400 font-mono">
                    量化防護
                  </span>
                </div>
                <div className="text-[11px] text-slate-400">
                  排除牛皮存股，聚焦主流板塊
                </div>
              </div>

              {/* 三大機制簡約卡片 */}
              <div className="grid grid-cols-1 md:grid-cols-3 gap-2.5 text-xs">
                {/* 1. 排除牛皮股 */}
                <div className="p-2.5 rounded-xl bg-slate-950/60 border border-slate-800/80 space-y-1">
                  <div className="flex items-center gap-1.5 font-bold text-rose-300 text-xs">
                    <Ban className="w-3.5 h-3.5 text-rose-400 flex-shrink-0" />
                    <span>1. 排除牛皮股</span>
                  </div>
                  <p className="text-slate-300 text-[11px] leading-relaxed">
                    剔除<strong className="text-white">電信三雄</strong>、<strong className="text-white">金融保險</strong>、<strong className="text-white">公用事業</strong>等低波動牛皮存股。
                  </p>
                </div>

                {/* 2. 波動度與量能 */}
                <div className="p-2.5 rounded-xl bg-slate-950/60 border border-slate-800/80 space-y-1">
                  <div className="flex items-center gap-1.5 font-bold text-amber-300 text-xs">
                    <Zap className="w-3.5 h-3.5 text-amber-400 flex-shrink-0" />
                    <span>2. 波動度與量能</span>
                  </div>
                  <p className="text-slate-300 text-[11px] leading-relaxed">
                    20日 ATR <strong className="text-white">≥ 2.5%</strong>、股價 <strong className="text-white">15~500 元</strong>、雙重流動性：<strong className="text-white">&lt;100元 ≥3,000張且≥1.5億／≥100元 ≥1,500張且≥2億</strong>。
                  </p>
                </div>

                {/* 3. 五大主流產業 */}
                <div className="p-2.5 rounded-xl bg-slate-950/60 border border-slate-800/80 space-y-1">
                  <div className="flex items-center gap-1.5 font-bold text-emerald-300 text-xs">
                    <Sparkles className="w-3.5 h-3.5 text-emerald-400 flex-shrink-0" />
                    <span>3. 五大主流產業</span>
                  </div>
                  <p className="text-slate-300 text-[11px] leading-relaxed">
                    聚焦 <strong className="text-white">AI 硬體</strong>、<strong className="text-white">設備與 CoWoS</strong>、<strong className="text-white">CPO 矽光子</strong>、<strong className="text-white">重電儲能</strong>、<strong className="text-white">低基期轉型</strong>。
                  </p>
                </div>
              </div>

              {/* 產業白名單快速篩選按鈕列 */}
              <div className="pt-2 border-t border-slate-800/80">
                <div className="text-xs font-semibold text-slate-300 mb-2 flex items-center gap-2">
                  <SlidersHorizontal className="w-3.5 h-3.5 text-slate-400" />
                  <span>產業快篩：</span>
                </div>
                <div className="flex flex-wrap gap-2">
                  {[
                    { id: 'all', label: '全部產業', icon: Sparkles },
                    { id: 'ai', label: 'AI 硬體周邊', icon: Cpu },
                    { id: 'cowos', label: '設備與 CoWoS', icon: Layers },
                    { id: 'cpo', label: 'CPO 矽光子', icon: Zap },
                    { id: 'power', label: '重電儲能', icon: Flame },
                    { id: 'turnaround', label: '低基期轉型', icon: Compass },
                  ].map((filter) => {
                    const Icon = filter.icon;
                    const isSelected = selectedIndustryFilter === filter.id;
                    return (
                      <button
                        key={filter.id}
                        onClick={() => {
                          setSelectedIndustryFilter(filter.id as any);
                          setSelectedHotSector(null);
                        }}
                        className={`px-3 py-1.5 rounded-xl text-xs font-medium transition-all flex items-center gap-1.5 cursor-pointer ${
                          isSelected && !selectedHotSector
                            ? 'bg-rose-600 text-white shadow-md shadow-rose-900/30 ring-1 ring-rose-400'
                            : 'bg-slate-800 text-slate-300 hover:bg-slate-700 hover:text-white'
                        }`}
                      >
                        <Icon className="w-3.5 h-3.5" />
                        <span>{filter.label}</span>
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* v4.0.0 🔥 全市場／今日資金熱度 Top 3 類股精簡橫條（嚴格過濾 0 檔放量漲與下跌族群） */}
              {strategyMode === 'momentum' && screenerData && (() => {
                const validHotSectors = (screenerData.hotSectors || []).filter((sec) =>
                  sec.source === 'fugle'
                    ? sec.avgChangePct > 0
                    : sec.advancingCount >= 1 && sec.avgChangePct > 0
                );
                const isFugleMarketHeat =
                  screenerData.hotSectorsSource === 'fugle' ||
                  validHotSectors.some((sec) => sec.source === 'fugle');

                return (
                  <div className="pt-2.5 border-t border-slate-800/80 flex flex-wrap items-center gap-2">
                    <div className="text-xs font-bold text-amber-300 flex items-center gap-1.5 mr-1 whitespace-nowrap">
                      <Flame className="w-3.5 h-3.5 text-amber-400 flex-shrink-0" />
                      <span>
                        {isFugleMarketHeat ? '🔥 全市場資金熱度 Top 3 類股：' : '🔥 今日資金熱度 Top 3 族群：'}
                      </span>
                    </div>

                    {validHotSectors.length === 0 ? (
                      <span className="px-2.5 py-1 rounded-xl text-xs font-medium bg-slate-800/80 border border-slate-700/80 text-slate-300">
                        ❄️ 今日無明顯強勢主流族群（盤面普跌）
                      </span>
                    ) : (
                      <>
                        {validHotSectors.map((sector, idx) => {
                          const isActive = selectedHotSector === sector.industryTheme;
                          const isFugleItem = sector.source === 'fugle';
                          return (
                            <button
                              key={sector.sectorCode || sector.industryTheme}
                              type="button"
                              onClick={() => {
                                if (isActive) {
                                  setSelectedHotSector(null);
                                } else {
                                  setSelectedHotSector(sector.industryTheme);
                                  setSelectedIndustryFilter('all');
                                  const kws = sector.matchKeywords || [];
                                  const matchedHasSector = screenerData.screenerList.some((s) => {
                                    const theme = (s.industryTheme || s.industry || '').trim();
                                    if (theme === sector.industryTheme) return true;
                                    if (kws.length > 0) {
                                      const text = `${s.industryTheme || ''} ${s.industry || ''} ${s.name || ''}`.toLowerCase();
                                      return kws.some((kw) => text.includes(kw.toLowerCase()));
                                    }
                                    return false;
                                  });
                                  if (screenerTab === 'matched' && !matchedHasSector) {
                                    setScreenerTab('all');
                                  }
                                }
                              }}
                              className={`px-2.5 py-1 rounded-xl text-xs font-semibold transition-all flex items-center gap-1.5 cursor-pointer border ${
                                isActive
                                  ? 'bg-amber-500/25 border-amber-400 text-amber-200 shadow-sm shadow-amber-900/40'
                                  : sector.isStrongCluster
                                  ? 'bg-rose-500/10 border-rose-500/35 text-rose-200 hover:bg-rose-500/20'
                                  : 'bg-slate-800/90 border-slate-700 text-slate-200 hover:bg-slate-700'
                              }`}
                              title="點擊即時篩選此類股對應之選股池個股（再點一次取消）"
                            >
                              <span className="text-[10px] font-mono text-amber-400 font-black">#{idx + 1}</span>
                              <span>{sector.industryTheme}</span>
                              <span className="text-[11px] font-mono font-bold text-rose-400">
                                +{sector.avgChangePct.toFixed(2)}%
                              </span>
                              <span className="text-[11px] font-mono text-emerald-300">
                                {isFugleItem
                                  ? `選股池 ${sector.totalCount} 檔`
                                  : `${sector.advancingCount}檔放量漲`}
                              </span>
                            </button>
                          );
                        })}
                        {selectedHotSector && (
                          <button
                            type="button"
                            onClick={() => setSelectedHotSector(null)}
                            className="px-2 py-1 rounded-lg text-[11px] font-medium bg-slate-800 hover:bg-slate-700 text-slate-300 border border-slate-700 cursor-pointer transition"
                          >
                            清除族群篩選
                          </button>
                        )}
                      </>
                    )}
                  </div>
                );
              })()}
            </div>

            {/* Sub-Tabs: Matched / All / Portfolio */}
            <div className="flex flex-col md:flex-row md:items-center justify-between gap-4 p-4 rounded-2xl bg-slate-900/80 border border-slate-800">
              <div className="flex flex-wrap items-center gap-2">
                <button
                  onClick={() => setScreenerTab('matched')}
                  className={`px-3.5 py-2 rounded-xl text-xs font-semibold transition-all flex items-center gap-1.5 ${
                    screenerTab === 'matched'
                      ? strategyMode === 'momentum'
                        ? 'bg-rose-600 text-white shadow'
                        : 'bg-indigo-600 text-white shadow'
                      : 'bg-slate-800 text-slate-400 hover:text-white'
                  }`}
                >
                  <Sparkles className="w-3.5 h-3.5" />
                  <span>
                    {strategyMode === 'momentum'
                      ? screenerData?.mode === 'intraday'
                        ? `🟢 盤中進場訊號 (${screenerData?.totalMatched ?? 0} 檔)`
                        : `符合動能突破 (${screenerData?.totalMatched ?? 0} 檔)`
                      : `符合價值轉型 (${turnaroundData?.totalMatched ?? 0} 檔)`}
                  </span>
                </button>

                <button
                  onClick={() => setScreenerTab('all')}
                  className={`px-3.5 py-2 rounded-xl text-xs font-semibold transition-all flex items-center gap-1.5 ${
                    screenerTab === 'all'
                      ? strategyMode === 'momentum'
                        ? 'bg-rose-600 text-white shadow'
                        : 'bg-indigo-600 text-white shadow'
                      : 'bg-slate-800 text-slate-400 hover:text-white'
                  }`}
                >
                  <SlidersHorizontal className="w-3.5 h-3.5" />
                  <span>
                    {strategyMode === 'momentum'
                      ? `法人動能監控池 (${screenerData?.totalScanned ?? 0} 檔)`
                      : `潛在價值轉型池 (${turnaroundData?.totalScanned ?? 0} 檔)`}
                  </span>
                </button>

                <button
                  onClick={() => setActiveModule('watchlist')}
                  className="px-3.5 py-2 rounded-xl text-xs font-semibold transition-all flex items-center gap-1.5 bg-slate-800 text-slate-400 hover:text-white"
                >
                  <Briefcase className="w-3.5 h-3.5 text-amber-400" />
                  <span>前往自選清單 ({portfolio.length} 檔)</span>
                </button>
              </div>

              {/* Cache status & Refresh Button */}
              <div className="flex items-center gap-3">
                <div className="text-[11px] text-slate-400 flex items-center gap-1.5">
                  <Clock className="w-3.5 h-3.5 text-slate-500" />
                  <span>
                    {screenerData?.mode === 'intraday'
                      ? '盤中 15 秒即時撮合快取'
                      : '盤後官方籌碼結算快取 30 分鐘'}
                  </span>
                </div>

                <button
                  onClick={handleForceRefresh}
                  disabled={isRefreshing}
                  className="px-3 py-1.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 text-xs font-medium flex items-center gap-1.5 disabled:opacity-50 transition"
                  title="重新整理獲取最新行情"
                >
                  <RefreshCw
                    className={`w-3.5 h-3.5 ${isRefreshing ? 'animate-spin text-rose-400' : ''}`}
                  />
                  <span>{isRefreshing ? '掃描中...' : '重新整理'}</span>
                </button>
              </div>
            </div>
            </>
            )}

            {/* TAB 1: MOMENTUM SCREENER CARDS */}
            {strategyMode === 'momentum' && (
              <div>
                {isScreenerLoading && !screenerData ? (
                  <div className="grid grid-cols-1 xl:grid-cols-2 gap-4 lg:gap-5">
                    {[1, 2, 3, 4].map((i) => (
                      <div
                        key={i}
                        className="h-64 rounded-3xl bg-slate-900 border border-slate-800 animate-pulse p-6"
                      />
                    ))}
                  </div>
                ) : displayedMomentumStocks.length === 0 ? (
                  (() => {
                    const activeRegime = screenerData?.marketRegime || marketData?.marketRegime;
                    const isNotStabilized = Boolean(activeRegime?.isMarketNotStabilized);
                    if (screenerTab === 'matched' && isNotStabilized) {
                      return (
                        <div className="p-10 sm:p-12 text-center rounded-3xl bg-gradient-to-b from-rose-950/50 via-slate-900/90 to-slate-950 border border-rose-500/50 shadow-xl">
                          <ShieldAlert className="w-12 h-12 text-rose-400 mx-auto mb-3" />
                          <p className="text-lg sm:text-xl font-black text-rose-200 tracking-tight">
                            🛑 大盤尚未出量止跌，空手觀望
                          </p>
                          <p className="text-xs sm:text-sm text-slate-300 mt-2 max-w-xl mx-auto leading-relaxed">
                            {activeRegime?.bearBrakeReason ||
                              '目前加權指數處於空頭架構且缺乏出量止跌訊號，系統嚴格執行風控紀律、不硬選標的，請耐心等待帶量站穩關鍵均線再行進場。'}
                          </p>
                        </div>
                      );
                    }
                    return (
                      <div className="p-12 text-center rounded-3xl bg-slate-900/50 border border-slate-800 text-slate-400">
                        <Target className="w-10 h-10 text-slate-600 mx-auto mb-3" />
                        <p className="text-base font-medium text-slate-300">
                          {screenerTab === 'matched'
                            ? '目前無完全符合動能發散之標的，請持續保持波段耐心觀望。'
                            : '查無符合搜尋條件之標的。'}
                        </p>
                        <p className="text-xs text-slate-500 mt-1">
                          趨勢操作鐵律：寧可錯過、不可做錯；耐心等待均線多頭、量增突破與法人買超同向。
                        </p>
                      </div>
                    );
                  })()
                ) : (() => {
                  const activeRegime = screenerData?.marketRegime || marketData?.marketRegime;
                  const isBearDefense = Boolean(
                    activeRegime?.isBearMarketBrake || activeRegime?.isMarketNotStabilized
                  );
                  const isCollapsedByBear = isBearDefense && !allowExpandInBearMarket;

                  return (
                    <div className="space-y-4">
                      {isBearDefense && (
                        <div className="p-4 sm:p-5 rounded-3xl bg-gradient-to-r from-rose-950/75 via-amber-950/45 to-slate-900 border-2 border-rose-500/60 shadow-lg flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                          <div className="space-y-1">
                            <p className="text-sm sm:text-base font-black text-rose-200">
                              🛑 大盤空頭架構（建議總倉位 0%～10%・暫停開新倉）
                            </p>
                            <p className="text-xs text-amber-100/85 leading-relaxed">
                              系統已自動收合選股清單以防逆勢接刀；若僅為盤後做功課建立觀察名單，請點擊下方展開。
                            </p>
                          </div>
                          <button
                            type="button"
                            onClick={() => setAllowExpandInBearMarket((prev) => !prev)}
                            className={`px-4 py-2 rounded-xl text-xs font-bold border transition-colors cursor-pointer whitespace-nowrap flex-shrink-0 ${
                              allowExpandInBearMarket
                                ? 'bg-slate-800 hover:bg-slate-700 border-slate-600 text-slate-200'
                                : 'bg-amber-500/20 hover:bg-amber-500/30 border-amber-400/60 text-amber-200'
                            }`}
                          >
                            {allowExpandInBearMarket
                              ? '重新收合清單'
                              : `展開選股清單（僅供做功課觀察・${displayedMomentumStocks.length} 檔）`}
                          </button>
                        </div>
                      )}

                      {!isCollapsedByBear && (
                  <div className="grid grid-cols-1 xl:grid-cols-2 gap-4 lg:gap-5">
                    {displayedMomentumStocks.map((stock) => {
                      const inPortfolio = portfolio.some((p) => p.symbol === stock.symbol);

                      return (
                        <div
                          key={stock.symbol}
                          className={`rounded-3xl bg-slate-900 border p-5 sm:p-6 shadow-md transition-all flex flex-col justify-between ${
                            stock.isIntradaySignal
                              ? 'border-emerald-500/80 hover:border-emerald-400 bg-gradient-to-b from-slate-900 via-emerald-950/25 to-slate-950 shadow-xl shadow-emerald-950/40 ring-1 ring-emerald-500/40'
                              : stock.isMatched
                              ? 'border-rose-500/40 hover:border-rose-500/80 bg-gradient-to-b from-slate-900 to-rose-950/10'
                              : 'border-slate-800 hover:border-slate-700'
                          }`}
                        >
                          <div>
                            {/* Card Header: 3-Tier Vertical Structure */}
                            {/* Block 1: Basic Identity (Left) & Real-time Price (Right) */}
                            <div className="flex items-center justify-between gap-3">
                              <div className="flex flex-wrap items-center gap-1.5 sm:gap-2 min-w-0">
                                <button
                                  onClick={() => handleOpenStockDetail(stock.symbol)}
                                  className="text-xl font-black text-white hover:text-rose-400 transition cursor-pointer text-left whitespace-nowrap"
                                  title="查看此股最近 5 日主力分點券商買賣超金額"
                                >
                                  {stock.name}
                                </button>
                                <button
                                  onClick={() => handleOpenStockDetail(stock.symbol)}
                                  className="text-xs font-mono px-2 py-0.5 rounded bg-slate-800 text-slate-300 hover:bg-slate-700 transition cursor-pointer flex-shrink-0"
                                  title="查看此股最近 5 日主力分點券商買賣超金額"
                                >
                                  {stock.symbol}
                                </button>
                                {stock.isIntradaySignal ? (
                                  <span className="text-xs px-2.5 py-0.5 rounded-full bg-emerald-500/20 border border-emerald-500/50 text-emerald-300 font-bold flex items-center gap-1.5 shadow-sm whitespace-nowrap flex-shrink-0">
                                    <span className="w-1.5 h-1.5 rounded-full bg-emerald-400" />
                                    🟢 盤中進場
                                  </span>
                                ) : stock.isMatched ? (
                                  <span className="text-xs px-2 py-0.5 rounded bg-rose-500/10 border border-rose-500/30 text-rose-400 font-medium whitespace-nowrap flex-shrink-0">
                                    {screenerData?.mode === 'intraday' ? '動能蓄勢' : '🔵 盤後精選'}
                                  </span>
                                ) : (
                                  <span className="text-xs px-2 py-0.5 rounded bg-slate-800 text-slate-400 font-medium whitespace-nowrap flex-shrink-0">
                                    波段認養池
                                  </span>
                                )}
                                <span className="text-xs px-2.5 py-0.5 rounded-full bg-rose-500/10 border border-rose-500/30 text-rose-300 font-semibold flex items-center gap-1 whitespace-nowrap flex-shrink-0">
                                  <Sparkles className="w-3 h-3 text-rose-400 flex-shrink-0" />
                                  <span>{stock.industryTheme || stock.industry}</span>
                                </span>
                                {stock.chipSourceTag === 'JOINT_LOCKED' || stock.isMajorLocked ? (
                                  <span className="text-[11px] px-2.5 py-0.5 rounded-full bg-emerald-500/15 border border-emerald-500/40 text-emerald-300 font-bold whitespace-nowrap flex-shrink-0">
                                    🔥 土洋合買
                                  </span>
                                ) : stock.chipSourceTag === 'FOREIGN_LOCKED' || stock.isForeignLocked ? (
                                  <span className="text-[11px] px-2.5 py-0.5 rounded-full bg-sky-500/15 border border-sky-500/40 text-sky-300 font-bold whitespace-nowrap flex-shrink-0">
                                    🌐 外資鎖碼
                                  </span>
                                ) : (
                                  <span className="text-[11px] px-2.5 py-0.5 rounded-full bg-purple-500/15 border border-purple-500/40 text-purple-300 font-bold whitespace-nowrap flex-shrink-0">
                                    🏦 投信認養
                                  </span>
                                )}
                                {stock.isHotSector && (
                                  <span className="text-[11px] px-2.5 py-0.5 rounded-full bg-amber-500/20 border border-amber-400/50 text-amber-200 font-bold whitespace-nowrap flex-shrink-0">
                                    🔥 主流齊漲族群
                                  </span>
                                )}
                                {stock.holdingPeriodLabel && (
                                  <span
                                    className={`text-[11px] px-2.5 py-0.5 rounded-full border font-bold whitespace-nowrap flex-shrink-0 ${
                                      stock.holdingPeriodLabel.includes('短線')
                                        ? 'bg-amber-500/15 border-amber-500/40 text-amber-300'
                                        : 'bg-cyan-500/15 border-cyan-500/40 text-cyan-300'
                                    }`}
                                  >
                                    {stock.holdingPeriodLabel}
                                  </span>
                                )}
                              </div>

                              <div className="text-right flex-shrink-0 pr-1">
                                <div className="text-2xl font-black text-white whitespace-nowrap">
                                  ${stock.price.toFixed(2)}
                                </div>
                                <div
                                  className={`text-xs sm:text-sm font-bold flex items-center justify-end whitespace-nowrap ${
                                    stock.change >= 0 ? 'text-rose-400' : 'text-emerald-400'
                                  }`}
                                >
                                  {stock.change >= 0 ? '+' : ''}
                                  {stock.change.toFixed(2)} (
                                  {stock.changePercent > 0 ? '+' : ''}
                                  {stock.changePercent.toFixed(2)}%)
                                </div>
                                {stock.alphaToday !== undefined && stock.alphaToday >= 1.0 && (
                                  <div className="mt-1 flex items-center justify-end">
                                    <span className="px-1.5 py-0.5 rounded-md bg-amber-500/15 border border-amber-500/30 text-amber-300 text-[10px] sm:text-xs font-bold whitespace-nowrap">
                                      🔥 強於大盤 +{stock.alphaToday.toFixed(1)}%
                                    </span>
                                  </div>
                                )}
                              </div>
                            </div>

                            {/* Block 2: Buy Rating Badge Full Row */}
                            <div className="mt-3 w-full space-y-1.5">
                              {renderBuyRatingBadge(stock.buyRatingScore, stock.buyRatingStars, stock.buyRatingBreakdown)}
                              {renderMarketStructureTags(stock.marketStructure)}
                              {stock.isHighDayTrading && (
                                <div className="flex items-center gap-2">
                                  <span className="px-2.5 py-1 rounded-xl bg-gradient-to-r from-orange-500/25 to-rose-500/20 border border-orange-500/60 text-orange-300 text-xs font-black flex items-center gap-1.5 shadow-sm">
                                    <span>
                                      {stock.dayTradingWarning ||
                                        `⚠️ 高當沖/隔日沖籌碼凌亂${stock.dayTradingRatio != null ? `（當沖率 ${stock.dayTradingRatio.toFixed(1)}%）` : ''}`}
                                    </span>
                                  </span>
                                </div>
                              )}
                              {stock.isKdGoldenCrossLow && (
                                <div className="flex items-center gap-2">
                                  <span className="px-2.5 py-1 rounded-xl bg-gradient-to-r from-emerald-500/20 to-cyan-500/20 border border-emerald-400/50 text-emerald-300 text-xs font-black flex items-center gap-1.5 shadow-sm">
                                    <span>
                                      📈 日KD低檔金叉
                                      {stock.kdK !== undefined && stock.kdD !== undefined
                                        ? ` (K ${stock.kdK} / D ${stock.kdD})`
                                        : ''}
                                    </span>
                                  </span>
                                </div>
                              )}
                              {stock.isGoldenBreakout && (
                                <div className="flex items-center gap-2">
                                  <span className="px-2.5 py-1 rounded-xl bg-gradient-to-r from-amber-500/20 to-rose-500/20 border border-amber-500/40 text-amber-300 text-xs font-black flex items-center gap-1.5 shadow-sm">
                                    <span>🔥 黃金起漲訊號 (RSI {stock.rsi14 ?? 50} / ADX {stock.adx14 ?? 25})</span>
                                  </span>
                                </div>
                              )}
                            </div>

                            {/* Block 3: Moving Averages & Advanced Indicators Display */}
                            <div className="mt-2 text-xs text-slate-400 flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
                              <div>5MA ${stock.ma5.toFixed(1)} / 10MA ${stock.ma10.toFixed(1)} / 20MA ${stock.ma20.toFixed(1)}</div>
                              <div className="flex items-center gap-1.5 text-[11px] font-mono">
                                {stock.rsi14 !== undefined && (
                                  <span className={`px-1.5 py-0.5 rounded border ${
                                    stock.rsi14 >= 45 && stock.rsi14 <= 65
                                      ? 'bg-amber-500/15 border-amber-500/30 text-amber-300 font-bold'
                                      : 'bg-slate-800 border-slate-700 text-slate-300'
                                  }`} title="14日 RSI 相對強弱指標 (45~65 為黃金起漲區)">
                                    RSI: {stock.rsi14}
                                  </span>
                                )}
                                {stock.adx14 !== undefined && (
                                  <span className={`px-1.5 py-0.5 rounded border ${
                                    stock.plusDI !== undefined && stock.minusDI !== undefined && stock.plusDI > stock.minusDI
                                      ? 'bg-emerald-500/15 border-emerald-500/30 text-emerald-300 font-bold'
                                      : 'bg-slate-800 border-slate-700 text-slate-300'
                                  }`} title={`ADX 趨向指標: ${stock.adx14} (+DI: ${stock.plusDI ?? '--'} / -DI: ${stock.minusDI ?? '--'})`}>
                                    ADX: {stock.adx14}
                                  </span>
                                )}
                                {stock.beta1Y !== undefined && (
                                  <span className="px-1.5 py-0.5 rounded bg-slate-800 border border-slate-700 text-slate-300" title="相對於加權指數之 1 年 Beta 值">
                                    Beta: {stock.beta1Y}
                                  </span>
                                )}
                              </div>
                            </div>

                            {/* 折疊切換按鈕 */}
                            <button
                              type="button"
                              onClick={() =>
                                setExpandedCardSymbols((prev) => ({
                                  ...prev,
                                  [stock.symbol]: !prev[stock.symbol],
                                }))
                              }
                              className="w-full mt-3 py-1.5 px-3 rounded-xl bg-slate-800/60 hover:bg-slate-800 border border-slate-700/60 text-xs font-semibold text-slate-300 hover:text-white transition-colors flex items-center justify-center gap-1.5 cursor-pointer shadow-sm select-none"
                            >
                              <span>📊 {expandedCardSymbols[stock.symbol] ? '收合詳細量化與法人明細 ▴' : '展開詳細量化與法人明細 ▾'}</span>
                            </button>

                            {/* 詳細數據折疊區 */}
                            {expandedCardSymbols[stock.symbol] && (
                              <div className="mt-3 space-y-3">
                                {/* Quant Indicators Row (5 Dimensions: 3 top + 2 bottom on desktop) */}
                                <div className="grid grid-cols-2 sm:grid-cols-3 gap-2.5 text-center">
                                  <div
                                    className={`p-2.5 rounded-xl border text-xs ${
                                      stock.isBullishMa
                                        ? stock.isIntradaySignal
                                          ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-300'
                                          : 'bg-rose-500/10 border-rose-500/30 text-rose-300'
                                        : 'bg-slate-950 border-slate-800 text-slate-400'
                                    }`}
                                  >
                                    <div className="text-[10px] text-slate-500 mb-0.5">均線排列</div>
                                    <div className="font-bold leading-snug">
                                      {stock.isBullishMa ? '5>10>20 多頭排列' : '整理未發散'}
                                    </div>
                                  </div>

                                  <div
                                    className={`p-2.5 rounded-xl border text-xs ${
                                      stock.isVolumeExpanding
                                        ? stock.isIntradaySignal
                                          ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-300'
                                          : 'bg-amber-500/10 border-amber-500/30 text-amber-300'
                                        : 'bg-slate-950 border-slate-800 text-slate-400'
                                    }`}
                                  >
                                    <div className="text-[10px] text-slate-500 mb-0.5">
                                      {screenerData?.mode === 'intraday' ? '預估全天成交量' : '量能攻擊'}
                                    </div>
                                    {screenerData?.mode === 'intraday' && stock.estVolume ? (
                                      <>
                                        <div className="font-bold">
                                          {stock.estVolume.toLocaleString()} 張
                                        </div>
                                        <div className="text-[11px] text-emerald-400 font-mono mt-0.5">
                                          ({stock.estVolumeRatio?.toFixed(1) || stock.volumeRatio.toFixed(1)}x)
                                        </div>
                                      </>
                                    ) : (
                                      <>
                                        <div className="font-bold">{stock.volumeRatio.toFixed(1)}x 均量</div>
                                        {stock.isVolumeExpanding && (
                                          <div className="text-[11px] text-amber-400 mt-0.5">(出量)</div>
                                        )}
                                      </>
                                    )}
                                  </div>

                                  <div
                                    className={`p-2.5 rounded-xl border text-xs ${
                                      stock.isTrustAccumulating
                                        ? 'bg-purple-500/10 border-purple-500/30 text-purple-300'
                                        : 'bg-slate-950 border-slate-800 text-slate-400'
                                    }`}
                                  >
                                    <div className="text-[10px] text-slate-500 mb-0.5">投信籌碼</div>
                                    <div className="font-bold leading-snug">
                                      {stock.consecutiveTrustDays > 0
                                        ? `連 ${stock.consecutiveTrustDays} 日買超`
                                        : '今日買超'}
                                    </div>
                                    <div className="text-[11px] font-mono text-rose-400 font-extrabold mt-0.5">
                                      {stock.trustNetLots > 0 ? '+' : ''}
                                      {stock.trustNetLots.toLocaleString()} 張
                                    </div>
                                  </div>

                                  {/* 20日 ATR% 波動度 */}
                                  <div className="p-2.5 rounded-xl border text-xs bg-slate-950 border-slate-800 text-slate-300">
                                    <div className="text-[10px] text-slate-500 mb-0.5">20日 ATR% 波動度</div>
                                    <div className="font-bold text-emerald-400">
                                      {stock.atrPct ? `${stock.atrPct}%` : '≥2.5%'}
                                    </div>
                                    <div className="text-[11px] text-emerald-500 font-normal mt-0.5">≥2.5% 達標</div>
                                  </div>

                                  {/* 5日均量／成交金額流動性 */}
                                  <div className="p-2.5 rounded-xl border text-xs bg-slate-950 border-slate-800 text-slate-300">
                                    <div className="text-[10px] text-slate-500 mb-0.5">5日均量 / 均額流動性</div>
                                    <div className="font-bold text-sky-400">
                                      {stock.volumeAvg5d ? `${stock.volumeAvg5d.toLocaleString()} 張` : '-'}
                                    </div>
                                    <div className="text-[11px] font-normal mt-0.5 flex flex-wrap items-center justify-center gap-x-1">
                                      {stock.volumeAvg5d && stock.price ? (
                                        <span className="text-slate-400">
                                          ({((stock.price * stock.volumeAvg5d * 1000) / 1e8).toFixed(1)}億)
                                        </span>
                                      ) : null}
                                      <span
                                        className={
                                          passesLiquidityFilter(stock.price, stock.volumeAvg5d)
                                            ? 'text-emerald-400'
                                            : 'text-rose-400'
                                        }
                                      >
                                        {passesLiquidityFilter(stock.price, stock.volumeAvg5d) ? '雙重達標' : '流動性不足'}
                                      </span>
                                    </div>
                                  </div>
                                </div>

                                {/* Overheated Warning */}
                                {stock.isOverheated ? (
                                  <div className="p-3 rounded-2xl bg-amber-500/15 border border-amber-500/30 text-xs text-amber-300 flex items-start gap-2">
                                    <ShieldAlert className="w-4 h-4 text-amber-400 flex-shrink-0 mt-0.5" />
                                    <div>
                                      <div className="font-bold">🚨 短線過熱・切勿追高！</div>
                                      <div className="text-amber-200/90 mt-0.5">
                                        20MA 乖離率達 +{stock.bias20ma.toFixed(1)}%（超過 10% 警戒線）。建議等待拉回 5MA (${stock.ma5.toFixed(1)}) 附近再擇機進場。
                                      </div>
                                    </div>
                                  </div>
                                ) : null}

                                {/* 三大法人當日籌碼買賣超與土洋對策 */}
                                <div className="p-3 rounded-2xl bg-slate-950/80 border border-slate-800 space-y-2 text-xs">
                                  <div className="flex flex-wrap items-center justify-between gap-2">
                                    <div className="flex items-center gap-2">
                                      <span className="text-[11px] font-semibold text-slate-400">法人籌碼走向</span>
                                      {stock.foreignNetLots !== null && stock.foreignNetLots > 0 && stock.trustNetLots > 0 ? (
                                        <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-emerald-500/20 text-emerald-300 border border-emerald-500/40 flex items-center gap-1.5 animate-pulse">
                                          <span className="w-1.5 h-1.5 rounded-full bg-emerald-400"></span>
                                          🔥 土洋合買
                                        </span>
                                      ) : stock.chipSourceTag === 'FOREIGN_LOCKED' || stock.isForeignLocked ? (
                                        <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-sky-500/20 text-sky-300 border border-sky-500/40">
                                          🌐 外資鎖碼
                                        </span>
                                      ) : stock.foreignNetLots !== null && stock.foreignNetLots < 0 && stock.trustNetLots > 0 ? (
                                        <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-amber-500/20 text-amber-300 border border-amber-500/40 flex items-center gap-1.5">
                                          <span className="w-1.5 h-1.5 rounded-full bg-amber-400"></span>
                                          外資對作調節
                                        </span>
                                      ) : stock.trustNetLots > 0 ? (
                                        <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-purple-500/20 text-purple-300 border border-purple-500/40">
                                          🏦 投信認養
                                        </span>
                                      ) : null}
                                    </div>
                                    {stock.consecutiveTrustDays > 0 ? (
                                      <span className="text-[10px] text-purple-300 font-mono">
                                        投信連 {stock.consecutiveTrustDays} 日買超
                                      </span>
                                    ) : (stock.consecutiveForeignDays ?? 0) >= 2 ? (
                                      <span className="text-[10px] text-sky-300 font-mono">
                                        外資連 {stock.consecutiveForeignDays} 日買超
                                      </span>
                                    ) : null}
                                  </div>
                                  <div className="grid grid-cols-3 gap-1.5 sm:gap-2 pt-1 font-mono text-center">
                                    <div className="p-1.5 rounded-xl bg-slate-900/90 border border-slate-800/80">
                                      <span className="text-[10px] text-slate-500 block font-sans">外資買賣超</span>
                                      <strong
                                        className={`text-[11px] sm:text-xs block font-bold whitespace-nowrap ${
                                          stock.foreignNetLots === null
                                            ? 'text-slate-500 font-normal'
                                            : stock.foreignNetLots > 0
                                            ? 'text-rose-400'
                                            : stock.foreignNetLots < 0
                                            ? 'text-emerald-400'
                                            : 'text-slate-300'
                                        }`}
                                      >
                                        {stock.foreignNetLots !== null
                                          ? `${stock.foreignNetLots > 0 ? '+' : ''}${stock.foreignNetLots.toLocaleString()} 張`
                                          : '無數據'}
                                      </strong>
                                    </div>
                                    <div className="p-1.5 rounded-xl bg-slate-900/90 border border-slate-800/80">
                                      <span className="text-[10px] text-slate-500 block font-sans">投信買賣超</span>
                                      <strong
                                        className={`text-[11px] sm:text-xs block font-bold whitespace-nowrap ${
                                          stock.trustNetLots > 0
                                            ? 'text-rose-400'
                                            : stock.trustNetLots < 0
                                            ? 'text-emerald-400'
                                            : 'text-slate-300'
                                        }`}
                                      >
                                        {stock.trustNetLots > 0 ? '+' : ''}
                                        {stock.trustNetLots.toLocaleString()} 張
                                      </strong>
                                    </div>
                                    <div className="p-1.5 rounded-xl bg-slate-900/90 border border-slate-800/80">
                                      <span className="text-[10px] text-slate-500 block font-sans">自營商</span>
                                      <strong
                                        className={`text-[11px] sm:text-xs block font-bold whitespace-nowrap ${
                                          stock.dealerNetLots === null
                                            ? 'text-slate-500 font-normal'
                                            : stock.dealerNetLots > 0
                                            ? 'text-rose-400'
                                            : stock.dealerNetLots < 0
                                            ? 'text-emerald-400'
                                            : 'text-slate-300'
                                        }`}
                                      >
                                        {stock.dealerNetLots !== null
                                          ? `${stock.dealerNetLots > 0 ? '+' : ''}${stock.dealerNetLots.toLocaleString()} 張`
                                          : '無數據'}
                                      </strong>
                                    </div>
                                  </div>
                                </div>
                              </div>
                            )}

                            {/* Quant Anchors (動態戰術即時進場點) */}
                            <div
                              className={`mt-3.5 p-3.5 rounded-2xl border space-y-2.5 ${
                                stock.isIntradaySignal
                                  ? 'bg-slate-950/90 border-emerald-500/40'
                                  : 'bg-slate-950/80 border-slate-800/80'
                              }`}
                            >
                              <div className="text-[11px] font-semibold flex flex-wrap items-center justify-between gap-1.5">
                                <div className="flex items-center gap-2">
                                  <span className={stock.isIntradaySignal ? 'text-emerald-300 font-bold' : 'text-slate-300 font-bold'}>
                                    {stock.isIntradaySignal ? '🟢 盤中即時進場錨定' : '波段量化錨定 (盈虧比 1:2)'}
                                  </span>
                                  {stock.entryTacticLabel && (
                                    <span
                                      className={`px-2 py-0.5 rounded-full text-[10px] font-bold border ${
                                        stock.entryTactic === 'EARLY_REBOUND'
                                          ? 'bg-emerald-500/20 border-emerald-400/60 text-emerald-300'
                                          : stock.entryTactic === 'BEARISH_BROKEN'
                                          ? 'bg-rose-500/20 border-rose-500/50 text-rose-300'
                                          : stock.entryTactic === 'BREAKOUT_BUY'
                                          ? 'bg-rose-500/15 border-rose-500/40 text-rose-300'
                                          : stock.entryTactic === 'WAIT_PULLBACK'
                                          ? 'bg-amber-500/15 border-amber-500/40 text-amber-300'
                                          : 'bg-emerald-500/15 border-emerald-500/40 text-emerald-300'
                                      }`}
                                    >
                                      {stock.entryTacticLabel}
                                    </span>
                                  )}
                                </div>
                                <span className="text-slate-500 font-mono text-[10px]">
                                  當周低點 ${stock.weeklyLow.toFixed(1)}
                                </span>
                              </div>

                              <div className="grid grid-cols-3 gap-2 text-center text-xs">
                                <div
                                  className={`p-2 rounded-xl border ${
                                    stock.entryTactic === 'EARLY_REBOUND'
                                      ? 'bg-emerald-950/40 border-emerald-400/60 text-emerald-200'
                                      : stock.entryTactic === 'BEARISH_BROKEN'
                                      ? 'bg-rose-950/40 border-rose-500/50 text-rose-200'
                                      : stock.entryTactic === 'BREAKOUT_BUY'
                                      ? 'bg-rose-950/40 border-rose-500/50 text-rose-200'
                                      : stock.entryTactic === 'WAIT_PULLBACK'
                                      ? 'bg-amber-950/40 border-amber-500/50 text-amber-200'
                                      : 'bg-emerald-950/40 border-emerald-500/50 text-emerald-200'
                                  }`}
                                >
                                  <div className="text-[10px] font-medium text-slate-300">
                                    {stock.entryTactic === 'EARLY_REBOUND'
                                      ? '🌱 早期反彈低接 (5MA)'
                                      : stock.entryTactic === 'BEARISH_BROKEN'
                                      ? '🚫 無安全買點 (破線)'
                                      : stock.entryTactic === 'BREAKOUT_BUY'
                                      ? '🎯 突破確認價'
                                      : stock.entryTactic === 'WAIT_PULLBACK'
                                      ? '⚠️ 建議回檔價 (5MA)'
                                      : '⏳ 建議低接價 (5MA/20MA)'}
                                  </div>
                                  <div className={`font-extrabold mt-0.5 ${
                                    stock.entryTactic === 'BEARISH_BROKEN' ? 'text-rose-400 text-xs sm:text-sm' : 'text-white text-base'
                                  }`}>
                                    {stock.entryTactic === 'BEARISH_BROKEN'
                                      ? '觀望無買點'
                                      : `$${(stock.suggestedEntryPrice ?? stock.price).toFixed(1)}`}
                                  </div>
                                </div>

                                <div className="p-2 rounded-xl bg-amber-950/40 border border-amber-900/60">
                                  <div className="text-[10px] text-amber-400 font-medium">
                                    初始硬停損 (2×ATR20 / 上限 -8%)
                                  </div>
                                  <div className="font-extrabold text-base text-amber-300 mt-0.5">
                                    ${stock.stopLossPrice.toFixed(2)}
                                  </div>
                                </div>

                                <div className="p-2 rounded-xl bg-purple-950/40 border border-purple-900/60">
                                  <div className="text-[10px] text-purple-400 font-medium">
                                    {stock.entryTactic === 'EARLY_REBOUND' ? '第一目標反壓 (20MA)' : stock.entryTactic === 'BEARISH_BROKEN' ? '反彈壓力價 (20MA)' : '目標獲利價'}
                                  </div>
                                  <div className="font-extrabold text-base text-purple-300 mt-0.5">
                                    ${(stock.targetPrice ?? Number((stock.price * 1.15).toFixed(1))).toFixed(1)}
                                  </div>
                                </div>
                              </div>

                              {(stock.ma10 > 0 || stock.trailingStopLabel) && (
                                <div className="text-[11px] text-amber-200/95 bg-amber-950/30 border border-amber-500/30 rounded-xl px-2.5 py-1.5 flex items-center justify-between gap-2">
                                  <span className="font-semibold">
                                    📈 進場獲利後移動停利參考：10MA ($
                                    {(stock.ma10 > 0 ? stock.ma10 : stock.trailingStopPrice ?? stock.ma5).toFixed(1)})
                                  </span>
                                </div>
                              )}

                              {stock.entryActionNote && (
                                <div className="text-[11px] text-indigo-300/90 bg-indigo-950/30 border border-indigo-900/40 rounded-xl px-2.5 py-1.5 flex items-start gap-1.5">
                                  <Sparkles className="w-3.5 h-3.5 text-indigo-400 flex-shrink-0 mt-0.5" />
                                  <span>{stock.entryActionNote}</span>
                                </div>
                              )}

                              <div className="text-[11px] text-slate-400 pt-0.5 flex items-center justify-between">
                                <span>{stock.actionNote}</span>
                              </div>
                            </div>
                          </div>

                          {/* Action Button & Volume */}
                          <div className="mt-4 pt-3 border-t border-slate-800/80 flex flex-wrap items-center justify-between gap-2.5">
                            <div className="text-xs text-slate-400 flex items-center gap-2 whitespace-nowrap">
                              <span>成交量 {stock.volume.toLocaleString()} 張</span>
                            </div>

                            <div className="flex flex-wrap items-center gap-2">
                              <button
                                onClick={() => handleOpenStockDetail(stock.symbol)}
                                className="px-2.5 py-1.5 rounded-xl text-xs font-bold bg-indigo-600/20 hover:bg-indigo-600 text-indigo-300 hover:text-white border border-indigo-500/40 flex items-center gap-1 transition cursor-pointer shadow-sm"
                                title="查看最近 5 日成交量最大前 5 家券商買賣超金額"
                              >
                                <Building2 className="w-3.5 h-3.5" />
                                <span>主力籌碼</span>
                              </button>

                              {(() => {
                                const inWatchRadar = watchRadarList.some(
                                  (w) => w.symbol === stock.symbol
                                );
                                return (
                                  <button
                                    onClick={() => handleToggleMomentumWatchRadar(stock)}
                                    className={`px-2.5 py-1.5 rounded-xl text-xs font-semibold flex items-center gap-1 transition cursor-pointer border ${
                                      inWatchRadar
                                        ? 'bg-cyan-500/20 text-cyan-300 border-cyan-500/50 hover:bg-cyan-500/30'
                                        : 'bg-slate-800/80 hover:bg-cyan-950/60 text-cyan-300 border-cyan-500/30'
                                    }`}
                                    title="加入積極觀察清單，盤中每 5 分鐘自動追蹤回測低接與出量起漲訊號並推播 LINE"
                                  >
                                    <Eye className="w-3.5 h-3.5" />
                                    <span>{inWatchRadar ? '觀察中' : '積極觀察'}</span>
                                  </button>
                                );
                              })()}

                              <button
                                onClick={() => handleToggleMomentumPortfolio(stock)}
                                className={`px-3 py-1.5 rounded-xl text-xs font-semibold flex items-center gap-1.5 transition cursor-pointer ${
                                  inPortfolio
                                    ? 'bg-slate-800 text-rose-400 border border-rose-500/30 hover:bg-slate-750'
                                    : stock.isIntradaySignal
                                    ? 'bg-emerald-600 hover:bg-emerald-500 text-white shadow-lg shadow-emerald-950/40'
                                    : 'bg-rose-600 hover:bg-rose-500 text-white shadow'
                                }`}
                              >
                                {inPortfolio ? (
                                  <>
                                    <Check className="w-3.5 h-3.5" />
                                    <span>已在自選</span>
                                  </>
                                ) : (
                                  <>
                                    <Plus className="w-3.5 h-3.5" />
                                    <span>加入自選</span>
                                  </>
                                )}
                              </button>
                            </div>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                      )}
                    </div>
                  );
                })()}
              </div>
            )}

            {/* TAB 2: TURNAROUND VALUE SCREENER CARDS */}
            {strategyMode === 'turnaround' && (
              <div>
                {isTurnaroundLoading && !turnaroundData ? (
                  <div className="grid grid-cols-1 xl:grid-cols-2 gap-4 lg:gap-5">
                    {[1, 2, 3, 4].map((i) => (
                      <div
                        key={i}
                        className="h-64 rounded-3xl bg-slate-900 border border-slate-800 animate-pulse p-6"
                      />
                    ))}
                  </div>
                ) : (() => {
                  const activeRegime = turnaroundData?.marketRegime || marketData?.marketRegime;
                  const isBearDefense = Boolean(
                    activeRegime?.isBearMarketBrake || activeRegime?.isMarketNotStabilized
                  );
                  const totalTurnaroundCount =
                    displayedTurnaroundStocks.length + displayedTurnaroundWatchPool.length;
                  const isCollapsedByBear =
                    isBearDefense && totalTurnaroundCount > 0 && !allowExpandInBearMarket;

                  return (
                  <div className="space-y-4">
                    {isBearDefense && totalTurnaroundCount > 0 && (
                      <div className="p-4 sm:p-5 rounded-3xl bg-gradient-to-r from-rose-950/75 via-amber-950/45 to-slate-900 border-2 border-rose-500/60 shadow-lg flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                        <div className="space-y-1">
                          <p className="text-sm sm:text-base font-black text-rose-200">
                            🛑 大盤空頭架構（建議總倉位 0%～10%・暫停開新倉）
                          </p>
                          <p className="text-xs text-amber-100/85 leading-relaxed">
                            系統已自動收合選股清單以防逆勢接刀；若僅為盤後做功課建立觀察名單，請點擊下方展開。
                          </p>
                        </div>
                        <button
                          type="button"
                          onClick={() => setAllowExpandInBearMarket((prev) => !prev)}
                          className={`px-4 py-2 rounded-xl text-xs font-bold border transition-colors cursor-pointer whitespace-nowrap flex-shrink-0 ${
                            allowExpandInBearMarket
                              ? 'bg-slate-800 hover:bg-slate-700 border-slate-600 text-slate-200'
                              : 'bg-amber-500/20 hover:bg-amber-500/30 border-amber-400/60 text-amber-200'
                          }`}
                        >
                          {allowExpandInBearMarket
                            ? '重新收合清單'
                            : `展開選股清單（僅供做功課觀察・${totalTurnaroundCount} 檔）`}
                        </button>
                      </div>
                    )}

                    {!isCollapsedByBear && (
                      <>
                    {displayedTurnaroundStocks.length === 0 ? (
                      (() => {
                        const isNotStabilized = Boolean(activeRegime?.isMarketNotStabilized);
                        if (screenerTab === 'matched' && isNotStabilized) {
                          return (
                            <div className="p-10 sm:p-12 text-center rounded-3xl bg-gradient-to-b from-rose-950/50 via-slate-900/90 to-slate-950 border border-rose-500/50 shadow-xl">
                              <ShieldAlert className="w-12 h-12 text-rose-400 mx-auto mb-3" />
                              <p className="text-lg sm:text-xl font-black text-rose-200 tracking-tight">
                                🛑 大盤尚未出量止跌，空手觀望
                              </p>
                              <p className="text-xs sm:text-sm text-slate-300 mt-2 max-w-xl mx-auto leading-relaxed">
                                {activeRegime?.bearBrakeReason ||
                                  '大盤尚未出現出量止跌訊號，系統不硬選低基期買進標的，避免逆勢接刀；下方基本面觀察池僅供追蹤籌碼。'}
                              </p>
                            </div>
                          );
                        }
                        return (
                          <div className="p-12 text-center rounded-3xl bg-slate-900/60 border border-slate-800 text-slate-400">
                            <Compass className="w-12 h-12 text-indigo-400/50 mx-auto mb-3" />
                            <p className="text-lg font-bold text-slate-200">
                              今日無符合低基期轉型之安全買點標的
                            </p>
                            <p className="text-xs text-slate-400 mt-2 max-w-lg mx-auto leading-relaxed">
                              系統遵循嚴格量化紀律（可操作買點需達買入評分 &ge; 50 分、近一年位階 &le; 35% 低檔、單月營收 YoY &ge; 8% 且累計營收 YoY &gt; 0%、雙重流動性 &lt;100元 &ge;3,000張且&ge;1.5億 / &ge;100元 &ge;1,500張且&ge;2億），絕不濫竽充數。
                            </p>
                          </div>
                        );
                      })()
                    ) : (
                      <div className="grid grid-cols-1 xl:grid-cols-2 gap-4 lg:gap-5">
                        {displayedTurnaroundStocks.map((stock) => renderTurnaroundCard(stock))}
                      </div>
                    )}

                    {/* ⏳ 基本面觀察池 (WATCH_POOL)：buyRatingScore >= 40 且 籌碼分 >= 20，預設收合 */}
                    {displayedTurnaroundWatchPool.length > 0 && (
                      <div className="mt-6 rounded-3xl bg-slate-900/70 border border-slate-800 overflow-hidden shadow-md">
                        <button
                          type="button"
                          onClick={() => setIsWatchPoolExpanded((prev) => !prev)}
                          className="w-full px-5 py-4 flex items-center justify-between gap-3 text-left hover:bg-slate-800/50 transition cursor-pointer select-none"
                        >
                          <div className="flex flex-wrap items-center gap-2.5">
                            <span className="text-sm sm:text-base font-black text-slate-200">
                              ⏳ 基本面觀察池（{(turnaroundData?.marketRegime?.isMarketNotStabilized || marketData?.marketRegime?.isMarketNotStabilized) ? '大盤未止跌・僅供觀察' : '等待止跌'}，點擊{isWatchPoolExpanded ? '收合' : '展開'} {displayedTurnaroundWatchPool.length} 檔）
                            </span>
                            <span className="text-[11px] px-2.5 py-0.5 rounded-full bg-slate-800 border border-slate-700 text-slate-400 font-mono">
                              評分 &ge; 40 分・籌碼 &ge; 20 分
                            </span>
                          </div>
                          <span className="text-slate-400 flex items-center gap-1 text-xs font-semibold flex-shrink-0">
                            <span>{isWatchPoolExpanded ? '收合' : '展開'}</span>
                            {isWatchPoolExpanded ? (
                              <ChevronUp className="w-4 h-4" />
                            ) : (
                              <ChevronDown className="w-4 h-4" />
                            )}
                          </span>
                        </button>

                        {isWatchPoolExpanded && (
                          <div className="p-4 sm:p-5 pt-1 border-t border-slate-800/80 grid grid-cols-1 xl:grid-cols-2 gap-4 lg:gap-5">
                            {displayedTurnaroundWatchPool.map((stock) => renderTurnaroundCard(stock))}
                          </div>
                        )}
                      </div>
                    )}
                      </>
                    )}
                  </div>
                  );
                })()}
              </div>
            )}

            {/* TAB 3: 👁️ 積極觀察中（尚未買進、專盯進場訊號） */}
            {strategyMode === 'watch_radar' && (
              <div className="space-y-4">
                <div className="p-4 rounded-2xl bg-cyan-950/25 border border-cyan-500/30 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                  <div className="space-y-1">
                    <div className="flex items-center gap-2 text-cyan-300 font-bold text-sm">
                      <Eye className="w-4 h-4 text-cyan-400" />
                      <span>👁️ 積極觀察中（{watchRadarList.length} 檔・尚未買進，專盯進場訊號）</span>
                    </div>
                    <p className="text-xs text-slate-300 leading-relaxed">
                      盤中 09:05～13:25 每 5 分鐘自動巡檢：① 回測至建議進場價 ±1.5% 且守穩（跌幅 &gt; -2%）；② 出量起漲（漲幅 +1.5%～+5.0%、收紅K且預估量比 ≥ 1.2x），觸發即推播 LINE 進場快訊。
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={refreshWatchRadarQuotes}
                    disabled={isRefreshingWatchRadar || watchRadarList.length === 0}
                    className="px-3.5 py-2 rounded-xl bg-cyan-600 hover:bg-cyan-500 disabled:opacity-50 text-white text-xs font-bold flex items-center gap-1.5 transition cursor-pointer flex-shrink-0 shadow"
                  >
                    <RefreshCw
                      className={`w-3.5 h-3.5 ${isRefreshingWatchRadar ? 'animate-spin' : ''}`}
                    />
                    <span>{isRefreshingWatchRadar ? '更新報價中...' : '刷新即時報價'}</span>
                  </button>
                </div>

                {watchRadarList.length === 0 ? (
                  <div className="p-10 rounded-3xl bg-slate-900/70 border border-slate-800 text-center space-y-3">
                    <Eye className="w-10 h-10 text-cyan-500/60 mx-auto" />
                    <div className="text-base font-bold text-white">尚未加入任何積極觀察標的</div>
                    <p className="text-xs text-slate-400 max-w-md mx-auto leading-relaxed">
                      在「強勢動能突破選股」或「低基期價值轉型選股」卡片右下角點擊「👁️ 積極觀察」，即可收進此清單並啟動盤中 LINE 進場訊號自動巡檢。
                    </p>
                  </div>
                ) : (
                  <div className="grid grid-cols-1 xl:grid-cols-2 gap-4">
                    {watchRadarList.map((item) => {
                      const liveQuote = watchRadarQuotes[item.symbol];
                      const fromMomentum = screenerData?.allStocks?.find((s) => s.symbol === item.symbol);
                      const fromTurnaround = turnaroundData?.allStocks?.find((s) => s.symbol === item.symbol);

                      const livePrice =
                        (liveQuote && liveQuote.price > 0 ? liveQuote.price : 0) ||
                        fromMomentum?.price ||
                        fromTurnaround?.price ||
                        item.targetEntryPrice;
                      const changePct =
                        liveQuote?.changePercent ??
                        fromMomentum?.changePercent ??
                        fromTurnaround?.changePercent ??
                        0;
                      const distPct =
                        item.targetEntryPrice > 0
                          ? Number(
                              (((livePrice - item.targetEntryPrice) / item.targetEntryPrice) * 100).toFixed(2)
                            )
                          : 0;
                      const avg5d =
                        item.volumeAvg5d || fromMomentum?.volumeAvg5d || fromTurnaround?.volumeAvg5d || 0;
                      const liveVolLots =
                        liveQuote?.volumeLots ?? fromMomentum?.volume ?? fromTurnaround?.volume ?? 0;

                      let volRatio: number | null =
                        fromMomentum?.estVolumeRatio ??
                        fromMomentum?.volumeRatio ??
                        (avg5d > 0 && liveVolLots > 0 ? Number((liveVolLots / avg5d).toFixed(2)) : null);
                      if (liveQuote && avg5d > 0 && liveQuote.volumeLots > 0) {
                        const nowParts = new Intl.DateTimeFormat('en-GB', {
                          timeZone: 'Asia/Taipei',
                          hour: '2-digit',
                          minute: '2-digit',
                          hour12: false,
                        })
                          .format(new Date())
                          .split(':');
                        const hh = Number(nowParts[0] || 0);
                        const mm = Number(nowParts[1] || 0);
                        const totalMins = hh * 60 + mm;
                        if (totalMins >= 9 * 60 + 5 && totalMins <= 13 * 60 + 30) {
                          const progress = Math.min(1, Math.max(0.06, (totalMins - 540) / 270));
                          volRatio = Number(((liveQuote.volumeLots / progress) / avg5d).toFixed(2));
                        } else {
                          volRatio = Number((liveQuote.volumeLots / avg5d).toFixed(2));
                        }
                      }

                      const officialDisp = liveQuote?.officialDisposition ?? null;
                      const isPullbackReady =
                        !officialDisp &&
                        item.targetEntryPrice > 0 &&
                        Math.abs(distPct) <= 1.5 &&
                        changePct > -2.0;
                      const isOpenRed = liveQuote?.open ? livePrice >= liveQuote.open : changePct > 0;
                      const isVolumeLaunch =
                        !officialDisp &&
                        changePct >= 1.5 &&
                        changePct <= 5.0 &&
                        isOpenRed &&
                        volRatio !== null &&
                        volRatio >= 1.2;
                      const safeStopLoss =
                        item.targetEntryPrice > 0 &&
                        (item.stopLossPrice <= 0 || item.stopLossPrice >= item.targetEntryPrice)
                          ? Number(
                              (
                                Math.min(
                                  item.targetEntryPrice,
                                  livePrice > 0 ? livePrice : item.targetEntryPrice
                                ) * 0.95
                              ).toFixed(1)
                            )
                          : item.stopLossPrice;
                      const inPortfolio = portfolio.some((p) => p.symbol === item.symbol);

                      return (
                        <div
                          key={item.symbol}
                          className={`p-5 rounded-3xl bg-slate-900 border transition-all shadow-lg space-y-3.5 ${
                            officialDisp
                              ? 'border-rose-500/60 shadow-rose-950/30'
                              : isPullbackReady || isVolumeLaunch
                              ? 'border-emerald-500/60 shadow-emerald-950/30'
                              : 'border-slate-800 hover:border-cyan-500/40'
                          }`}
                        >
                          <div className="flex items-start justify-between gap-3">
                            <div>
                              <div className="flex flex-wrap items-center gap-2">
                                <span className="text-lg font-black text-white">{item.name}</span>
                                <span className="px-2 py-0.5 rounded-lg bg-slate-800 text-slate-300 font-mono text-xs font-bold">
                                  {item.symbol}
                                </span>
                                <span
                                  className={`px-2 py-0.5 rounded-lg text-[11px] font-bold border ${
                                    item.strategyType === 'turnaround'
                                      ? 'bg-indigo-500/15 border-indigo-500/40 text-indigo-300'
                                      : 'bg-rose-500/15 border-rose-500/40 text-rose-300'
                                  }`}
                                >
                                  {item.strategyType === 'turnaround' ? '低基期轉型' : '強勢動能'}
                                </span>
                                {officialDisp && (
                                  <span
                                    className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-rose-600/25 border border-rose-500/60 text-rose-300"
                                    title={officialDisp.reason || '官方處置期間（分盤交易、流動性受限，暫不觸發買進）'}
                                  >
                                    🚨 處置股警戒（{officialDisp.period}）
                                  </span>
                                )}
                                {isPullbackReady && (
                                  <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-emerald-500/20 border border-emerald-500/50 text-emerald-300">
                                    🎯 回測低接訊號
                                  </span>
                                )}
                                {isVolumeLaunch && (
                                  <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-amber-500/20 border border-amber-500/50 text-amber-300">
                                    ⚡ 出量起漲訊號
                                  </span>
                                )}
                                {renderMarketStructureTags(
                                  fromMomentum?.marketStructure ??
                                    fromTurnaround?.marketStructure ??
                                    item.marketStructure
                                )}
                              </div>
                              {item.note && (
                                <p className="text-xs text-slate-400 mt-1 line-clamp-1">{item.note}</p>
                              )}
                            </div>

                            <div className="text-right flex-shrink-0">
                              <div className="text-xl font-black font-mono text-white">
                                ${livePrice > 0 ? livePrice.toFixed(2) : '—'}
                              </div>
                              <div
                                className={`text-xs font-mono font-bold ${
                                  changePct > 0
                                    ? 'text-rose-400'
                                    : changePct < 0
                                    ? 'text-emerald-400'
                                    : 'text-slate-400'
                                }`}
                              >
                                {changePct >= 0 ? '+' : ''}
                                {changePct.toFixed(2)}%
                              </div>
                            </div>
                          </div>

                          <div className="grid grid-cols-3 gap-2 text-center font-mono text-xs">
                            <div className="p-2.5 rounded-xl bg-slate-950 border border-slate-800">
                              <div className="text-[10px] text-slate-400 mb-0.5">建議進場價</div>
                              <div className="text-white font-bold text-sm">
                                ${item.targetEntryPrice > 0 ? item.targetEntryPrice.toFixed(1) : '—'}
                              </div>
                              <div
                                className={`text-[10px] mt-0.5 font-semibold ${
                                  Math.abs(distPct) <= 1.5
                                    ? 'text-emerald-400'
                                    : distPct > 0
                                    ? 'text-amber-300'
                                    : 'text-sky-300'
                                }`}
                              >
                                距進場 {distPct >= 0 ? '+' : ''}
                                {distPct}%
                              </div>
                            </div>

                            <div className="p-2.5 rounded-xl bg-slate-950 border border-slate-800">
                              <div className="text-[10px] text-slate-400 mb-0.5">今日量比</div>
                              <div
                                className={`font-bold text-sm ${
                                  volRatio !== null && volRatio >= 1.2
                                    ? 'text-amber-300'
                                    : 'text-slate-200'
                                }`}
                              >
                                {volRatio !== null ? `${volRatio}x` : '—'}
                              </div>
                              <div className="text-[10px] text-slate-500 mt-0.5">
                                {liveVolLots > 0 ? `${liveVolLots.toLocaleString()} 張` : '等待量能'}
                              </div>
                            </div>

                            <div className="p-2.5 rounded-xl bg-amber-950/30 border border-amber-900/50">
                              <div className="text-[10px] text-amber-400 mb-0.5">建議防守停損</div>
                              <div className="text-amber-300 font-bold text-sm">
                                ${safeStopLoss > 0 ? safeStopLoss.toFixed(1) : '—'}
                              </div>
                              <div className="text-[10px] text-slate-500 mt-0.5">
                                加入 {item.addedAt.slice(5, 10)}
                              </div>
                            </div>
                          </div>

                          <div className="pt-2.5 border-t border-slate-800/80 flex flex-wrap items-center justify-between gap-2">
                            <button
                              type="button"
                              onClick={() => handleRemoveWatchRadarItem(item.symbol)}
                              className="px-2.5 py-1.5 rounded-xl text-xs font-semibold text-slate-400 hover:text-rose-400 hover:bg-rose-950/40 border border-slate-800 flex items-center gap-1 transition cursor-pointer"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                              <span>移出觀察</span>
                            </button>

                            <div className="flex items-center gap-2">
                              <button
                                type="button"
                                onClick={() => handleOpenStockDetail(item.symbol)}
                                className="px-2.5 py-1.5 rounded-xl text-xs font-bold bg-indigo-600/20 hover:bg-indigo-600 text-indigo-300 hover:text-white border border-indigo-500/40 flex items-center gap-1 transition cursor-pointer"
                              >
                                <Building2 className="w-3.5 h-3.5" />
                                <span>主力籌碼</span>
                              </button>

                              <button
                                type="button"
                                onClick={() => handleConvertWatchRadarToPortfolio(item)}
                                className="px-3 py-1.5 rounded-xl text-xs font-bold bg-emerald-600 hover:bg-emerald-500 text-white flex items-center gap-1.5 transition cursor-pointer shadow"
                              >
                                <Plus className="w-3.5 h-3.5" />
                                <span>{inPortfolio ? '調整自選建倉' : '轉入正式自選建倉'}</span>
                              </button>
                            </div>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        {/* ========================================================================= */}
        {/* MODULE 3: 自選股清單 (WatchlistView) 與波段健康度警報機制                    */}
        {/* ========================================================================= */}
        {activeModule === 'watchlist' && (
          <WatchlistView
            portfolio={enrichedPortfolio}
            tradeHistory={tradeHistory}
            initialCapital={initialCapital}
            syncStatus={syncStatus}
            onUpdateInitialCapital={handleUpdateInitialCapital}
            onClosePosition={handleClosePosition}
            onDeleteTradeRecord={handleDeleteTradeRecord}
            onUpdateItem={handleUpdatePortfolioItem}
            onRemoveItem={handleRemovePortfolioItem}
            onNavigateToScreener={() => setActiveModule('screener')}
            searchQuery={searchQuery}
            onRefreshQuotes={refreshWatchlistQuotes}
            isRefreshingQuotes={isRefreshingWatchlistQuotes}
            lastQuotesUpdatedAt={lastWatchlistQuotesUpdatedAt}
            onOpenStockDetail={handleOpenStockDetail}
            onAddStockBySymbol={handleAddStockBySymbol}
            watchlistBriefing={watchlistBriefing}
            isBriefingLoading={isWatchlistBriefingLoading}
            isBriefingGenerating={isWatchlistBriefingGenerating}
            onGenerateBriefing={loadWatchlistBriefing}
            onExportBackup={handleExportBackup}
            onImportBackup={handleImportBackup}
          />
        )}
      </main>

      {/* ========================================================================= */}
      {/* 股票詳情與主力分點籌碼統計面板 (Stock Detail & Top 5 Brokers Modal)         */}
      {/* ========================================================================= */}
      {selectedStockSymbol && (
        <StockDetailModal
          symbol={selectedStockSymbol}
          isOpen={isStockDetailOpen}
          onClose={handleCloseStockDetail}
          isInPortfolio={portfolio.some((p) => p.symbol === selectedStockSymbol)}
          isInWatchRadar={watchRadarList.some((w) => w.symbol === selectedStockSymbol)}
          onToggleWatchRadar={handleToggleWatchRadarFromLookup}
          onTogglePortfolio={(stk) => {
            const exists = portfolio.some((p) => p.symbol === stk.symbol);
            if (exists) {
              handleRemovePortfolioItemBySymbol(stk.symbol);
            } else {
              openAddPortfolioDialog({
                symbol: stk.symbol,
                name: stk.name || `股票${stk.symbol}`,
                currentPrice: stk.price,
                suggestedEntryPrice: stk.price,
                stopLossPrice:
                  stk.stopLossPrice > 0
                    ? stk.stopLossPrice
                    : Number((stk.price * 0.93).toFixed(2)),
                targetPrice: Number((stk.price * 1.2).toFixed(2)),
                strategyType: 'momentum',
                defaultNotes: '【主力籌碼觀察】波段追蹤標的',
                score: null,
                bias20ma: null,
              });
            }
          }}
        />
      )}

      {/* ========================================================================= */}
      {/* 個股量化雙策略體檢對話框 (Stock Strategy Audit Modal)                     */}
      {/* ========================================================================= */}
      {isAuditModalOpen && (
        <StockStrategyAuditModal
          symbol={auditSymbol}
          isOpen={isAuditModalOpen}
          onClose={handleCloseStrategyAudit}
          onOpenStockDetail={handleOpenStockDetail}
          onAddToPortfolio={handleOpenAddPortfolioFromAudit}
          isInPortfolio={auditSymbol ? portfolio.some((p) => p.symbol === auditSymbol) : false}
          portfolioSymbols={portfolio.map((p) => p.symbol)}
          isInWatchRadar={auditSymbol ? watchRadarList.some((w) => w.symbol === auditSymbol) : false}
          watchRadarSymbols={watchRadarList.map((w) => w.symbol)}
          onToggleWatchRadar={handleToggleWatchRadarFromLookup}
        />
      )}

      {/* ========================================================================= */}
      {/* 建立自選持股確認小視窗 (Open Position Confirmation Dialog)                */}
      {/* ========================================================================= */}
      {pendingAddDraft && (
        <div
          className="fixed inset-0 z-[60] flex items-center justify-center p-4 bg-slate-950/80 backdrop-blur-sm animate-fadeIn"
          onClick={() => setPendingAddDraft(null)}
        >
          <div
            className="w-full max-w-md rounded-3xl bg-slate-900 border border-indigo-500/40 p-6 shadow-2xl space-y-4 max-h-[92vh] overflow-y-auto"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between pb-3 border-b border-slate-800">
              <div className="flex items-center gap-2">
                <Plus className="w-5 h-5 text-indigo-400" />
                <h3 className="text-base font-bold text-white">建立自選持股確認</h3>
              </div>
              <button
                type="button"
                onClick={() => setPendingAddDraft(null)}
                className="p-1 rounded-lg text-slate-400 hover:text-white transition cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-3 rounded-2xl bg-slate-950/80 border border-slate-800 space-y-2 text-xs font-mono">
              <div className="flex items-center justify-between">
                <span className="text-slate-400">股票標的</span>
                <span className="text-white font-bold">
                  {pendingAddDraft.name} ({pendingAddDraft.symbol})
                </span>
              </div>
              <div className="flex items-center justify-between">
                <span className="text-slate-400">最新即時現價</span>
                <span className="text-indigo-300 font-bold">
                  ${pendingAddDraft.currentPrice.toFixed(2)}
                  {pendingAddDraft.changePercent !== undefined && (
                    <span
                      className={`ml-1.5 text-[11px] ${
                        pendingAddDraft.changePercent >= 0 ? 'text-rose-400' : 'text-emerald-400'
                      }`}
                    >
                      ({pendingAddDraft.changePercent >= 0 ? '+' : ''}
                      {pendingAddDraft.changePercent.toFixed(2)}%)
                    </span>
                  )}
                </span>
              </div>
            </div>

            <div className="space-y-3">
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="text-xs text-slate-400 block mb-1">買進成本價 (TWD)</label>
                  <input
                    type="number"
                    step="0.05"
                    min="0"
                    value={addDialogEntryPrice || ''}
                    onChange={(e) => setAddDialogEntryPrice(parseFloat(e.target.value) || 0)}
                    className="w-full bg-slate-950 border border-slate-700 rounded-xl px-3 py-2 text-white font-mono font-bold focus:border-indigo-500 focus:outline-none"
                  />
                </div>
                <div>
                  <label className="text-xs text-slate-400 block mb-1">買進張數 (張)</label>
                  <input
                    type="number"
                    step="1"
                    min="1"
                    value={addDialogLots}
                    onChange={(e) =>
                      setAddDialogLots(Math.max(1, parseInt(e.target.value, 10) || 1))
                    }
                    className="w-full bg-slate-950 border border-slate-700 rounded-xl px-3 py-2 text-white font-mono font-bold focus:border-indigo-500 focus:outline-none"
                  />
                </div>
              </div>

              <div className="grid grid-cols-3 gap-2.5">
                <div>
                  <label className="text-xs text-slate-400 block mb-1">手續費折數 (折)</label>
                  <input
                    type="number"
                    step="1"
                    min="10"
                    max="100"
                    value={addDialogFeeDiscount}
                    onChange={(e) =>
                      setAddDialogFeeDiscount(
                        Math.min(100, Math.max(10, parseFloat(e.target.value) || 60))
                      )
                    }
                    className="w-full bg-slate-950 border border-slate-700 rounded-xl px-2.5 py-2 text-white font-mono font-bold text-sm focus:border-indigo-500 focus:outline-none"
                  />
                </div>
                <div>
                  <label className="text-xs text-amber-400/90 block mb-1">停損防守價</label>
                  <input
                    type="number"
                    step="0.05"
                    min="0"
                    value={addDialogStopLoss || ''}
                    onChange={(e) => setAddDialogStopLoss(parseFloat(e.target.value) || 0)}
                    className="w-full bg-slate-950 border border-amber-800/60 rounded-xl px-2.5 py-2 text-amber-300 font-mono font-bold text-sm focus:border-amber-500 focus:outline-none"
                  />
                </div>
                <div>
                  <label className="text-xs text-purple-400/90 block mb-1">目標價</label>
                  <input
                    type="number"
                    step="0.05"
                    min="0"
                    value={addDialogTargetPrice || ''}
                    onChange={(e) => setAddDialogTargetPrice(parseFloat(e.target.value) || 0)}
                    className="w-full bg-slate-950 border border-purple-800/60 rounded-xl px-2.5 py-2 text-purple-300 font-mono font-bold text-sm focus:border-purple-500 focus:outline-none"
                  />
                </div>
              </div>

              <div>
                <label className="text-xs text-slate-400 block mb-1">建倉備註 (選填)</label>
                <input
                  type="text"
                  value={addDialogNotes}
                  onChange={(e) => setAddDialogNotes(e.target.value)}
                  className="w-full bg-slate-950 border border-slate-700 rounded-xl px-3 py-2 text-xs text-white placeholder-slate-500 focus:border-indigo-500 focus:outline-none"
                  placeholder="例：回測5MA試單 / 突破放量買進（留空自動帶入策略摘要）"
                />
              </div>

              {/* 即時試算預估交割扣款金額（含手續費）與 2% 單筆固定風險倉位提示 */}
              {(() => {
                const costAmt = Math.max(0, addDialogEntryPrice) * Math.max(1, addDialogLots) * 1000;
                const safeDiscount = Math.min(100, Math.max(10, addDialogFeeDiscount || 60));
                const buyFee =
                  costAmt > 0
                    ? Math.max(20, Math.round(costAmt * 0.001425 * (safeDiscount / 100)))
                    : 0;
                const totalSettlement = costAmt + buyFee;

                const riskPerShare = addDialogEntryPrice - addDialogStopLoss;
                const riskPerLot = riskPerShare * 1000;
                const maxRiskBudget = initialCapital * 0.02;
                const suggestedMaxLots =
                  riskPerLot > 0 && maxRiskBudget > 0
                    ? Math.max(1, Math.floor(maxRiskBudget / riskPerLot))
                    : null;
                const isOverRiskHint = suggestedMaxLots !== null && addDialogLots > suggestedMaxLots;

                return (
                  <div className="space-y-2">
                    <div className="p-3 rounded-xl bg-slate-950 border border-slate-800 text-xs font-mono space-y-1.5">
                      <div className="flex items-center justify-between text-slate-400">
                        <span>成交價金 ({addDialogLots} 張)</span>
                        <span className="text-slate-200">${Math.round(costAmt).toLocaleString()}</span>
                      </div>
                      <div className="flex items-center justify-between text-slate-400">
                        <span>預估買進手續費 ({safeDiscount} 折)</span>
                        <span className="text-slate-200">${buyFee.toLocaleString()}</span>
                      </div>
                      <div className="flex items-center justify-between border-t border-slate-800 pt-1.5">
                        <span className="text-slate-300 font-semibold">預估交割扣款金額（含手續費）</span>
                        <span className="text-indigo-400 font-black text-sm">
                          ${Math.round(totalSettlement).toLocaleString()} TWD
                        </span>
                      </div>
                    </div>

                    {suggestedMaxLots !== null ? (
                      <div
                        className={`px-3 py-2 rounded-xl border text-[11px] leading-relaxed ${
                          isOverRiskHint
                            ? 'bg-amber-950/40 border-amber-500/50 text-amber-200'
                            : 'bg-sky-950/30 border-sky-500/30 text-sky-200'
                        }`}
                      >
                        💡 風控參考：若單筆最大虧損控制在總資金 2%（$
                        {Math.round(maxRiskBudget).toLocaleString()}），建議買進上限約{' '}
                        <strong className="text-white font-mono">{suggestedMaxLots} 張</strong>
                        {isOverRiskHint ? '（目前張數略高於建議值，請自行評估倉位風險）' : ''}
                      </div>
                    ) : (
                      <div className="px-3 py-2 rounded-xl border bg-slate-950/60 border-slate-800 text-[11px] text-slate-400">
                        💡 風控參考：將停損防守價設於買進成本價下方，系統將自動試算 2% 單筆風險建議買進上限張數。
                      </div>
                    )}
                  </div>
                );
              })()}
            </div>

            <div className="flex items-center justify-end gap-2.5 pt-2">
              <button
                type="button"
                onClick={() => setPendingAddDraft(null)}
                className="px-4 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs font-bold transition cursor-pointer"
              >
                取消
              </button>
              <button
                type="button"
                disabled={!addDialogEntryPrice || addDialogEntryPrice <= 0 || addDialogLots < 1}
                onClick={handleConfirmAddPortfolio}
                className="px-4 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-500 disabled:opacity-40 disabled:cursor-not-allowed text-white text-xs font-bold transition cursor-pointer shadow-md"
              >
                確認加入自選
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

