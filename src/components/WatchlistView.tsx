import React, { useState, useMemo, useRef } from 'react';
import {
  Briefcase,
  AlertTriangle,
  ShieldAlert,
  Sparkles,
  TrendingUp,
  TrendingDown,
  Trash2,
  CheckCircle2,
  ArrowUpRight,
  ArrowDownRight,
  PlusCircle,
  RefreshCw,
  Clock,
  Building2,
  ChevronDown,
  ChevronUp,
  SunMedium,
  Wallet,
  Trophy,
  DollarSign,
  Edit3,
  Download,
  Upload,
  Database,
  Calendar,
  X,
  Target,
  FileSpreadsheet,
  Plus,
} from 'lucide-react';
import {
  PortfolioStockItem,
  TradeRecordItem,
  WatchlistBriefingResponse,
} from '../types/stock';
import { MarkdownRenderer } from './MarkdownRenderer';
import { evaluatePositionExit } from '../utils/exits';

interface WatchlistViewProps {
  portfolio: PortfolioStockItem[];
  tradeHistory?: TradeRecordItem[];
  initialCapital?: number;
  syncStatus?: {
    connected: boolean;
    provider: 'supabase' | 'local_store';
    message: string;
  };
  onUpdateInitialCapital?: (capital: number) => void;
  onClosePosition?: (trade: Omit<TradeRecordItem, 'id'>, removePortfolioId: string) => void;
  onDeleteTradeRecord?: (id: string) => void;
  onUpdateItem: (id: string, updates: Partial<PortfolioStockItem>) => void;
  onRemoveItem: (id: string) => void;
  onNavigateToScreener: () => void;
  searchQuery?: string;
  onRefreshQuotes?: () => void;
  isRefreshingQuotes?: boolean;
  lastQuotesUpdatedAt?: string;
  onOpenStockDetail?: (symbol: string) => void;
  onAddStockBySymbol?: (symbol: string) => Promise<boolean>;
  watchlistBriefing?: WatchlistBriefingResponse | null;
  isBriefingLoading?: boolean;
  isBriefingGenerating?: boolean;
  onGenerateBriefing?: (force?: boolean) => void;
  onExportBackup?: () => void;
  onImportBackup?: (file: File) => void;
}

export function WatchlistView({
  portfolio,
  tradeHistory = [],
  initialCapital = 1000000,
  syncStatus,
  onUpdateInitialCapital,
  onClosePosition,
  onDeleteTradeRecord,
  onUpdateItem,
  onRemoveItem,
  onNavigateToScreener,
  searchQuery = '',
  onRefreshQuotes,
  isRefreshingQuotes = false,
  lastQuotesUpdatedAt = '',
  onOpenStockDetail,
  onAddStockBySymbol,
  watchlistBriefing,
  isBriefingLoading = false,
  isBriefingGenerating = false,
  onGenerateBriefing,
  onExportBackup,
  onImportBackup,
}: WatchlistViewProps) {
  // Tab Switcher: 'active' (持股中部位) | 'history' (已平倉歷史戰績)
  const [activeTab, setActiveTab] = useState<'active' | 'history'>('active');

  const [isBriefingExpanded, setIsBriefingExpanded] = useState(true);
  const [quickSymbol, setQuickSymbol] = useState('');
  const [isAdding, setIsAdding] = useState(false);
  const [addError, setAddError] = useState<string | null>(null);

  // Capital Edit Modal
  const [isCapitalModalOpen, setIsCapitalModalOpen] = useState(false);
  const [capitalInput, setCapitalInput] = useState<string>(String(initialCapital));

  // Close Position Modal State
  const [closingStock, setClosingStock] = useState<PortfolioStockItem | null>(null);
  const [closeType, setCloseType] = useState<'TAKE_PROFIT' | 'STOP_LOSS'>('TAKE_PROFIT');
  const [closePrice, setClosePrice] = useState<number>(0);
  const [closeLots, setCloseLots] = useState<number>(1);
  const [closeNote, setCloseNote] = useState<string>('');

  // Add Position (加碼買進) Modal State
  const [addingStock, setAddingStock] = useState<PortfolioStockItem | null>(null);
  const [addPrice, setAddPrice] = useState<number>(0);
  const [addLots, setAddLots] = useState<number>(1);
  const [addNote, setAddNote] = useState<string>('');

  const handleOpenAddPositionModal = (stock: PortfolioStockItem) => {
    setAddingStock(stock);
    setAddPrice(stock.currentPrice ?? stock.entryPrice);
    setAddLots(1);
    setAddNote('');
  };

  const handleConfirmAddPosition = () => {
    if (!addingStock || addLots <= 0 || addPrice <= 0) return;
    const oldShares = addingStock.sharesLots;
    const oldEntryPrice = addingStock.entryPrice;
    const newShares = oldShares + addLots;
    const newEntryPrice = Number(
      ((oldEntryPrice * oldShares + addPrice * addLots) / newShares).toFixed(2)
    );

    const todayStr = new Date().toISOString().split('T')[0];
    const addLog = `[加碼 ${todayStr}: +${addLots}張 @$${addPrice.toFixed(2)}${addNote ? ` (${addNote})` : ''}]`;
    const newNotes = addingStock.notes ? `${addingStock.notes} ${addLog}` : addLog;

    onUpdateItem(addingStock.id, {
      sharesLots: newShares,
      entryPrice: newEntryPrice,
      notes: newNotes,
    });

    setAddingStock(null);
  };

  const fileInputRef = useRef<HTMLInputElement>(null);

  const handleQuickAdd = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanSymbol = quickSymbol.trim();
    if (!cleanSymbol) {
      setAddError('請輸入台股代號、股票名稱或常見英文 (例: 2330、台積電、TSMC)');
      return;
    }
    if (portfolio.some((p) => p.symbol === cleanSymbol || p.name === cleanSymbol)) {
      setAddError(`股票 ${cleanSymbol} 已在自選清單中`);
      return;
    }
    if (onAddStockBySymbol) {
      setIsAdding(true);
      setAddError(null);
      const success = await onAddStockBySymbol(cleanSymbol);
      setIsAdding(false);
      if (success) {
        setQuickSymbol('');
      } else {
        setAddError(`查無對應之台股代號或名稱「${cleanSymbol}」，請確認後重試`);
      }
    }
  };

  // Filter portfolio by search query
  const filteredPortfolio = portfolio.filter((item) => {
    if (!searchQuery.trim()) return true;
    const q = searchQuery.trim().toLowerCase();
    return (
      item.symbol.toLowerCase().includes(q) ||
      item.name.toLowerCase().includes(q) ||
      (item.notes && item.notes.toLowerCase().includes(q))
    );
  });

  // Calculate stocks with active health alerts
  const alertStocks = portfolio.filter(
    (item) =>
      item.decisionRating !== 'SHAKEOUT_HOLD' &&
      item.healthAlerts &&
      item.healthAlerts.some((a) => a.severity === 'danger' || a.severity === 'warning')
  );

  // 1. 現存持股未實現損益統計 (含真實台股手續費低消 20 元與 0.3% 證交稅)
  const activeMetrics = useMemo(() => {
    let totalCost = 0;
    let totalValue = 0;
    let totalGrossPL = 0;
    let totalFeeCost = 0;
    let totalNetPL = 0;

    for (const item of portfolio) {
      const curPrice = item.currentPrice ?? item.entryPrice;
      const cost = item.entryPrice * item.sharesLots * 1000;
      const value = curPrice * item.sharesLots * 1000;
      const feeDiscount = typeof item.feeDiscount === 'number' && !isNaN(item.feeDiscount) ? item.feeDiscount : 60;
      const discountRatio = feeDiscount / 100;
      const buyFee = Math.max(20, Math.round(cost * 0.001425 * discountRatio));
      const sellFee = Math.max(20, Math.round(value * 0.001425 * discountRatio));
      const sellTax = Math.round(value * 0.003);
      const feeTotal = item.feeCostTotal ?? (buyFee + sellFee + sellTax);
      const gross = item.unrealizedPL ?? (value - cost);
      const net = item.netPL ?? (gross - feeTotal);

      totalCost += cost;
      totalValue += value;
      totalGrossPL += gross;
      totalFeeCost += feeTotal;
      totalNetPL += net;
    }

    const unrealizedReturnPct = totalCost > 0 ? Number(((totalNetPL / totalCost) * 100).toFixed(2)) : 0;
    return {
      totalCost,
      totalValue,
      totalGrossPL,
      totalFeeCost,
      totalNetPL,
      totalUnrealizedPL: totalNetPL, // 對齊淨值真實金額
      unrealizedReturnPct,
      count: portfolio.length,
    };
  }, [portfolio]);

  // 2. 已平倉歷史交易紀錄統計 (Trade Diary Statistics)
  const historyMetrics = useMemo(() => {
    const totalTrades = tradeHistory.length;
    let totalRealizedPL = 0;
    let winCount = 0;
    let lossCount = 0;
    let totalWinAmount = 0;
    let totalLossAmount = 0;

    for (const t of tradeHistory) {
      totalRealizedPL += t.realizedPL;
      if (t.realizedPL > 0) {
        winCount++;
        totalWinAmount += t.realizedPL;
      } else if (t.realizedPL < 0) {
        lossCount++;
        totalLossAmount += Math.abs(t.realizedPL);
      }
    }

    const winRate = totalTrades > 0 ? Number(((winCount / totalTrades) * 100).toFixed(1)) : 0;
    const avgWin = winCount > 0 ? totalWinAmount / winCount : 0;
    const avgLoss = lossCount > 0 ? totalLossAmount / lossCount : 0;
    const profitFactor = avgLoss > 0 ? Number((avgWin / avgLoss).toFixed(2)) : avgWin > 0 ? 99 : 0;

    return {
      totalTrades,
      winCount,
      lossCount,
      winRate,
      totalRealizedPL,
      profitFactor,
    };
  }, [tradeHistory]);

  // 2.5 v5.0.0 量化實測 30 筆復盤統計（依策略與進場大盤環境拆解）
  const quantReviewStats = useMemo(() => {
    const summarize = (items: TradeRecordItem[]) => {
      const count = items.length;
      let winCount = 0;
      let netPL = 0;
      for (const t of items) {
        const pl = t.netPL ?? t.realizedPL;
        netPL += pl;
        if (pl > 0) winCount++;
      }
      const winRate = count > 0 ? Number(((winCount / count) * 100).toFixed(1)) : 0;
      return { count, winCount, winRate, netPL };
    };

    const momentumTrades = tradeHistory.filter((t) => (t.strategyType || 'momentum') === 'momentum');
    const turnaroundTrades = tradeHistory.filter((t) => t.strategyType === 'turnaround');

    const bullTrades = tradeHistory.filter((t) => /大盤:多頭/.test(t.notes || ''));
    const bearTrades = tradeHistory.filter((t) => /大盤:空頭/.test(t.notes || ''));
    const untaggedTrades = tradeHistory.filter((t) => !/大盤:(多頭|空頭)/.test(t.notes || ''));

    return {
      totalCount: tradeHistory.length,
      progressPct: Math.min(100, Number(((tradeHistory.length / 30) * 100).toFixed(1))),
      isThresholdMet: tradeHistory.length >= 30,
      byStrategy: {
        momentum: summarize(momentumTrades),
        turnaround: summarize(turnaroundTrades),
      },
      byMarket: {
        bull: summarize(bullTrades),
        bear: summarize(bearTrades),
        untagged: summarize(untaggedTrades),
      },
    };
  }, [tradeHistory]);

  // 3. 操盤手總資產淨值統計 (初始本金 + 已實現損益 + 未實現淨損益)
  const netWorth = initialCapital + historyMetrics.totalRealizedPL + activeMetrics.totalNetPL;
  const netWorthReturnPct = initialCapital > 0 ? Number((((netWorth - initialCapital) / initialCapital) * 100).toFixed(2)) : 0;

  // 打開平倉確認對話框
  const handleOpenCloseModal = (stock: PortfolioStockItem, type: 'TAKE_PROFIT' | 'STOP_LOSS') => {
    setClosingStock(stock);
    setCloseType(type);
    setClosePrice(stock.currentPrice ?? stock.entryPrice);
    setCloseLots(stock.sharesLots);
    setCloseNote(type === 'TAKE_PROFIT' ? '波段達標停利落袋' : '跌破均線紀律停損');
  };

  // 確認平倉並存入交易日記 (扣除買賣手續費及 0.3% 證交稅之真實淨已實現損益)
  const handleConfirmClose = () => {
    if (!closingStock) return;
    const exitP = closePrice > 0 ? closePrice : (closingStock.currentPrice ?? closingStock.entryPrice);
    const lots = closeLots > 0 ? closeLots : closingStock.sharesLots;
    const costAmt = closingStock.entryPrice * lots * 1000;
    const exitAmt = exitP * lots * 1000;
    const feeDiscount = typeof closingStock.feeDiscount === 'number' && !isNaN(closingStock.feeDiscount) ? closingStock.feeDiscount : 60;
    const discountRatio = feeDiscount / 100;
    const buyFee = Math.max(20, Math.round(costAmt * 0.001425 * discountRatio));
    const sellFee = Math.max(20, Math.round(exitAmt * 0.001425 * discountRatio));
    const sellTax = Math.round(exitAmt * 0.003);
    const totalFees = buyFee + sellFee + sellTax;
    const grossPL = exitAmt - costAmt;
    const realizedPL = grossPL - totalFees;
    const returnPct = costAmt > 0
      ? Number(((realizedPL / costAmt) * 100).toFixed(2))
      : 0;

    // 計算持有天數
    let holdingDays = 1;
    if (closingStock.entryDate) {
      try {
        const eTime = new Date(closingStock.entryDate).getTime();
        const nowTime = new Date().getTime();
        holdingDays = Math.max(1, Math.round((nowTime - eTime) / (1000 * 60 * 60 * 24)));
      } catch {}
    }

    const todayDate = new Date().toISOString().split('T')[0];

    // v5.0.0：平倉歸檔時保留建倉時的 [實測|大盤:...|評分:...|乖離:...] 結構化標籤
    const testTagMatch = closingStock.notes?.match(/\[實測\|[^\]]+\]/);
    const trimmedCloseNote = closeNote.trim();
    const finalCloseNote =
      testTagMatch && !trimmedCloseNote.includes('[實測|')
        ? trimmedCloseNote
          ? `${trimmedCloseNote} ${testTagMatch[0]}`
          : testTagMatch[0]
        : trimmedCloseNote;

    if (onClosePosition) {
      onClosePosition(
        {
          symbol: closingStock.symbol,
          name: closingStock.name,
          strategyType: closingStock.strategyType || 'momentum',
          entryPrice: closingStock.entryPrice,
          exitPrice: exitP,
          sharesLots: lots,
          entryDate: closingStock.entryDate || todayDate,
          exitDate: todayDate,
          exitType: closeType,
          realizedPL,
          returnPct,
          holdingDays,
          feeDiscount,
          feeCostTotal: totalFees,
          netPL: realizedPL,
          netReturnPct: returnPct,
          notes: finalCloseNote,
        },
        closingStock.id
      );
    }

    setClosingStock(null);
  };

  const handleSaveCapital = (e: React.FormEvent) => {
    e.preventDefault();
    const val = Number(capitalInput.replace(/,/g, ''));
    if (!isNaN(val) && val > 0 && onUpdateInitialCapital) {
      onUpdateInitialCapital(val);
      setIsCapitalModalOpen(false);
    }
  };

  const handleFileInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file && onImportBackup) {
      onImportBackup(file);
      e.target.value = '';
    }
  };

  return (
    <div className="space-y-6 animate-fadeIn">
      {/* ========================================================================= */}
      {/* 0. 📊 TOP SECTION: 操盤手資金管理與總淨值總覽 (Capital Management Card)    */}
      {/* ========================================================================= */}
      <section className="rounded-3xl bg-gradient-to-br from-slate-900 via-slate-900 to-slate-950 border border-slate-800 shadow-2xl p-5 sm:p-7 relative overflow-hidden">
        {/* Ambient Glow */}
        <div className="absolute top-0 right-0 w-96 h-96 bg-indigo-600/10 rounded-full blur-3xl pointer-events-none" />

        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-5 pb-5 border-b border-slate-800">
          <div>
            <div className="flex flex-wrap items-center gap-3">
              <div className="w-11 h-11 rounded-2xl bg-gradient-to-br from-indigo-500/20 via-amber-500/20 to-rose-500/20 border border-indigo-500/40 flex items-center justify-center shadow-md">
                <Wallet className="w-6 h-6 text-amber-400" />
              </div>
              <div>
                <div className="flex items-center gap-2">
                  <h1 className="text-xl font-black text-white">操盤手資金管理與歷史交易日記</h1>
                  {syncStatus && (
                    <span
                      className={`text-[11px] px-2.5 py-0.5 rounded-full font-mono font-bold flex items-center gap-1 border ${
                        syncStatus.connected
                          ? 'bg-emerald-500/15 border-emerald-500/40 text-emerald-400'
                          : 'bg-amber-500/15 border-amber-500/40 text-amber-300'
                      }`}
                      title={syncStatus.message}
                    >
                      <Database className="w-3 h-3" />
                      <span>{syncStatus.connected ? 'Supabase 雲端同步中' : '本機持久化備援'}</span>
                    </span>
                  )}
                </div>
                <p className="text-xs text-slate-400 mt-0.5">
                  自訂本金、總淨值試算、生涯勝率統計與已平倉真實損益紀錄
                </p>
              </div>
            </div>
          </div>

          {/* Backup / Export / Import / Refresh buttons */}
          <div className="flex flex-wrap items-center gap-2.5">
            {onRefreshQuotes && (
              <button
                onClick={onRefreshQuotes}
                disabled={isRefreshingQuotes}
                className="px-3 py-1.5 rounded-xl bg-slate-800 hover:bg-slate-700 border border-slate-700 text-xs font-bold text-slate-200 hover:text-white flex items-center gap-1.5 transition active:scale-95 cursor-pointer disabled:opacity-50"
                title="立即刷新持股現價"
              >
                <RefreshCw className={`w-3.5 h-3.5 text-rose-400 ${isRefreshingQuotes ? 'animate-spin' : ''}`} />
                <span>{isRefreshingQuotes ? '更新中...' : '刷新現價'}</span>
              </button>
            )}

            {onExportBackup && (
              <button
                onClick={onExportBackup}
                className="px-3 py-1.5 rounded-xl bg-slate-800/90 hover:bg-slate-700 border border-slate-700 text-xs font-medium text-slate-300 hover:text-white flex items-center gap-1.5 transition cursor-pointer"
                title="匯出持股與交易日記備份檔 (JSON)"
              >
                <Download className="w-3.5 h-3.5 text-indigo-400" />
                <span>匯出備份</span>
              </button>
            )}

            {onImportBackup && (
              <>
                <input
                  type="file"
                  ref={fileInputRef}
                  onChange={handleFileInputChange}
                  accept=".json"
                  className="hidden"
                />
                <button
                  onClick={() => fileInputRef.current?.click()}
                  className="px-3 py-1.5 rounded-xl bg-slate-800/90 hover:bg-slate-700 border border-slate-700 text-xs font-medium text-slate-300 hover:text-white flex items-center gap-1.5 transition cursor-pointer"
                  title="從備份檔恢復持股與交易日記"
                >
                  <Upload className="w-3.5 h-3.5 text-emerald-400" />
                  <span>匯入還原</span>
                </button>
              </>
            )}
          </div>
        </div>

        {/* 4 核心資金指標面板 Grid */}
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-3.5 pt-5">
          {/* 指標 1: 自訂初始本金 */}
          <div className="p-4 rounded-2xl bg-slate-950/80 border border-slate-800 flex flex-col justify-between relative group">
            <div className="flex items-center justify-between text-xs text-slate-400">
              <span>初始操作本金</span>
              <button
                onClick={() => {
                  setCapitalInput(String(initialCapital));
                  setIsCapitalModalOpen(true);
                }}
                className="p-1 rounded-md bg-slate-800 text-slate-400 hover:text-amber-400 hover:bg-slate-700 transition cursor-pointer"
                title="修改初始本金金額"
              >
                <Edit3 className="w-3.5 h-3.5" />
              </button>
            </div>
            <div className="mt-2">
              <div className="text-xl sm:text-2xl font-black font-mono text-white">
                ${initialCapital.toLocaleString()}
              </div>
              <div className="text-[11px] text-slate-500 font-mono mt-0.5">
                可隨時點擊 ✏️ 調整本金基數
              </div>
            </div>
          </div>

          {/* 指標 2: 總資產淨值與總報酬率 */}
          <div className="p-4 rounded-2xl bg-slate-950/80 border border-slate-800 flex flex-col justify-between">
            <div className="text-xs text-slate-400">總資產淨值 (含已/未實現)</div>
            <div className="mt-2">
              <div className="text-xl sm:text-2xl font-black font-mono text-white">
                ${Math.round(netWorth).toLocaleString()}
              </div>
              <div
                className={`text-[11px] font-mono font-bold mt-0.5 flex items-center gap-1 ${
                  netWorthReturnPct >= 0 ? 'text-rose-400' : 'text-emerald-400'
                }`}
              >
                <span>總報酬率</span>
                <span>{netWorthReturnPct >= 0 ? '+' : ''}{netWorthReturnPct}%</span>
              </div>
            </div>
          </div>

          {/* 指標 3: 累計已實現損益 */}
          <div className="p-4 rounded-2xl bg-slate-950/80 border border-slate-800 flex flex-col justify-between">
            <div className="text-xs text-slate-400">累計已實現損益</div>
            <div className="mt-2">
              <div
                className={`text-xl sm:text-2xl font-black font-mono ${
                  historyMetrics.totalRealizedPL >= 0 ? 'text-rose-400' : 'text-emerald-400'
                }`}
              >
                {historyMetrics.totalRealizedPL >= 0 ? '+' : ''}${Math.round(historyMetrics.totalRealizedPL).toLocaleString()}
              </div>
              <div className="text-[11px] text-slate-500 font-mono mt-0.5">
                共平倉 {historyMetrics.totalTrades} 筆交易日記
              </div>
            </div>
          </div>

          {/* 指標 4: 生涯勝率 */}
          <div className="p-4 rounded-2xl bg-slate-950/80 border border-slate-800 flex flex-col justify-between">
            <div className="flex items-center justify-between text-xs text-slate-400">
              <span>歷史勝率</span>
              <Trophy className="w-3.5 h-3.5 text-amber-400" />
            </div>
            <div className="mt-2">
              <div className="text-xl sm:text-2xl font-black font-mono text-amber-400">
                {historyMetrics.winRate}%
              </div>
              <div className="text-[11px] text-slate-400 font-mono mt-0.5">
                {historyMetrics.winCount}勝 {historyMetrics.lossCount}敗 (賺賠比 {historyMetrics.profitFactor}x)
              </div>
            </div>
          </div>
        </div>
      </section>

      {/* ========================================================================= */}
      {/* 1. 📊 自選持股籌碼健診戰報 */}
      {/* ========================================================================= */}
      {(() => {
        const isPast2130Taipei = (() => {
          if (typeof watchlistBriefing?.isPast2130 === 'boolean') return watchlistBriefing.isPast2130;
          const now = new Date();
          const timeStr = now.toLocaleTimeString('zh-TW', { timeZone: 'Asia/Taipei', hour12: false });
          const [h, m] = timeStr.split(':').map(Number);
          return h * 60 + m >= 21 * 60 + 30;
        })();

        const isNoStocks = portfolio.length === 0 || watchlistBriefing?.status === 'NO_STOCKS';

        return (
          <section className="rounded-3xl bg-gradient-to-br from-slate-900 via-slate-900 to-slate-950 border border-slate-800 shadow-xl p-5 sm:p-6 relative overflow-hidden">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pb-3 border-b border-slate-800/80">
              <div className="flex items-center gap-3">
                <div className="w-10 h-10 rounded-2xl bg-amber-500/20 border border-amber-500/30 flex items-center justify-center">
                  <SunMedium className="w-5 h-5 text-amber-400" />
                </div>
                <div>
                  <div className="flex flex-wrap items-center gap-2">
                    <h2 className="text-base sm:text-lg font-bold text-white">自選籌碼健診戰報</h2>
                    {isNoStocks ? (
                      <span className="text-[10px] px-2.5 py-0.5 rounded-full bg-slate-800 border border-slate-700 text-slate-400 font-semibold">
                        自選尚無標的
                      </span>
                    ) : watchlistBriefing?.isGenerated && watchlistBriefing.markdown ? (
                      <span className="text-[10px] px-2.5 py-0.5 rounded-full bg-emerald-500/15 border border-emerald-500/40 text-emerald-300 font-semibold flex items-center gap-1.5">
                        <span className="w-1.5 h-1.5 rounded-full bg-emerald-400"></span>
                        🛡️ 20:30 籌碼結算定稿
                      </span>
                    ) : !isPast2130Taipei ? (
                      <span className="text-[10px] px-2.5 py-0.5 rounded-full bg-amber-500/15 border border-amber-500/40 text-amber-300 font-semibold">
                        ⏳ 20:30 融資券結算後定稿
                      </span>
                    ) : (
                      <span className="text-[10px] px-2.5 py-0.5 rounded-full bg-indigo-500/15 border border-indigo-500/40 text-indigo-300 font-semibold">
                        ⏳ 籌碼健檢整理中
                      </span>
                    )}
                    <span className="text-[10px] px-2 py-0.5 rounded-full bg-indigo-500/15 border border-indigo-500/30 text-indigo-300 font-mono flex items-center gap-1">
                      <Sparkles className="w-3 h-3 text-indigo-400" />
                      {watchlistBriefing?.model || 'AI 籌碼推理'}
                    </span>
                  </div>
                  <p className="text-xs text-slate-400 mt-0.5">
                    分析持股籌碼消長與關鍵均線防守
                  </p>
                </div>
              </div>

              <div className="flex items-center gap-2">
                <button
                  onClick={() => onGenerateBriefing?.(true)}
                  disabled={isBriefingGenerating || portfolio.length === 0}
                  className="px-2.5 py-1.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 text-xs font-medium flex items-center gap-1.5 transition disabled:opacity-50 cursor-pointer shadow-sm"
                  title="重新生成戰報"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${isBriefingGenerating ? 'animate-spin text-amber-400' : 'text-slate-400'}`} />
                  <span>{isBriefingGenerating ? '體檢中...' : '手動刷新'}</span>
                </button>

                <button
                  onClick={() => setIsBriefingExpanded((prev) => !prev)}
                  className="p-1.5 rounded-xl bg-slate-800 text-slate-400 hover:text-white transition cursor-pointer"
                  title={isBriefingExpanded ? '收合戰報' : '展開戰報'}
                >
                  {isBriefingExpanded ? <ChevronUp className="w-4 h-4" /> : <ChevronDown className="w-4 h-4" />}
                </button>
              </div>
            </div>

            {isBriefingGenerating ? (
              <div className="mt-4 p-6 rounded-2xl bg-slate-950/90 border border-indigo-500/30 flex flex-col items-center justify-center text-center space-y-3">
                <Sparkles className="w-8 h-8 text-amber-400 animate-spin" />
                <p className="text-sm font-bold text-white">Gemini Ai 正在為您的持股進行量化體檢...</p>
              </div>
            ) : isNoStocks ? (
              <div className="mt-4 p-6 rounded-2xl bg-slate-950/60 border border-slate-800/80 text-center flex flex-col items-center justify-center space-y-2">
                <span className="text-2xl">📋</span>
                <h4 className="text-sm font-bold text-white">目前自選清單無標的，暫不生成戰報</h4>
                <p className="text-xs text-slate-400 max-w-md">
                  啟動無持股防浪費保護：請先加入追蹤股票，系統將於每日 20:30 融資券結算後自動進行深度籌碼健檢。
                </p>
              </div>
            ) : (!watchlistBriefing || !watchlistBriefing.isGenerated || !watchlistBriefing.markdown) ? (
              <div className="mt-4 p-5 rounded-2xl bg-slate-950/60 border border-slate-800/80 text-center flex flex-col items-center justify-center">
                <h4 className="text-sm font-bold text-white">
                  {!isPast2130Taipei
                    ? '⏳ 今日自選籌碼健檢將於 20:30 融資券結算後自動產出'
                    : '今日自選持股戰報尚未鎖定'}
                </h4>
                <p className="text-xs text-slate-400 mt-1 mb-4 max-w-md">
                  每逢交易日 20:30 全市場融資券正式出爐後，系統將自動針對您的 {portfolio.length} 檔持股執行深層籌碼與防洗盤驗證；您亦可提前手動產出。
                </p>
                <button
                  onClick={() => onGenerateBriefing?.(true)}
                  disabled={isBriefingGenerating || portfolio.length === 0}
                  className="px-5 py-2.5 rounded-xl bg-gradient-to-r from-amber-500 via-rose-500 to-indigo-600 text-white font-bold text-xs flex items-center gap-2 shadow-lg cursor-pointer disabled:opacity-50 active:scale-95"
                >
                  <Sparkles className="w-4 h-4 text-amber-200" />
                  <span>⚡ 立即執行籌碼體檢 (Gemini AI)</span>
                </button>
              </div>
            ) : isBriefingExpanded ? (
              <div className="mt-4 p-5 rounded-2xl bg-slate-950/80 border border-slate-800/90">
                <MarkdownRenderer content={watchlistBriefing.markdown} />
                <div className="mt-4 pt-3 border-t border-slate-800/80 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-2 text-[11px] text-slate-500">
                  <span className="flex items-center gap-1.5 text-emerald-400/90 font-medium">
                    <span className="w-1.5 h-1.5 rounded-full bg-emerald-400" />
                    🛡️ 20:30 全日籌碼結算定稿（已鎖定・Supabase 雲端持久化・0秒秒開）
                  </span>
                  <button
                    onClick={() => onGenerateBriefing?.(true)}
                    disabled={isBriefingGenerating}
                    className="px-2.5 py-1 rounded-lg bg-slate-900 hover:bg-slate-800 text-indigo-300 hover:text-white border border-indigo-500/30 text-[11px] font-medium flex items-center gap-1.5 transition disabled:opacity-50 cursor-pointer"
                    title="強制重新呼叫 Gemini AI 重整並更新雲端定稿 (?force=true)"
                  >
                    <RefreshCw className={`w-3 h-3 ${isBriefingGenerating ? 'animate-spin text-amber-400' : ''}`} />
                    <span>{isBriefingGenerating ? '體檢中...' : '🔄 手動刷新'}</span>
                  </button>
                </div>
              </div>
            ) : null}
          </section>
        );
      })()}

      {/* ========================================================================= */}
      {/* 2. 🚨 自選股破線/減碼警訊清單 (Red Alert Card)                             */}
      {/* ========================================================================= */}
      {alertStocks.length > 0 && (
        <section className="rounded-3xl bg-gradient-to-br from-rose-950/50 via-slate-900 to-rose-950/30 border-2 border-rose-500/70 shadow-2xl p-5 relative overflow-hidden">
          <div className="flex items-center gap-3 pb-3 border-b border-rose-500/30">
            <ShieldAlert className="w-6 h-6 text-rose-400 animate-pulse" />
            <div>
              <div className="flex items-center gap-2">
                <h3 className="text-base sm:text-lg font-black text-rose-300">
                  🚨 自選股破線/減碼警訊 ({alertStocks.length} 檔)
                </h3>
              </div>
              <p className="text-xs text-rose-200/80">
                波段紀律最高原則：破線即走、杜絕凹單！
              </p>
            </div>
          </div>

          <div className="mt-3 space-y-2.5">
            {alertStocks.map((stock) => {
              const curPrice = stock.currentPrice ?? stock.entryPrice;
              const isTrulyBroken =
                stock.decisionRating === 'CONFIRMED_STOP_LOSS' ||
                stock.decisionRating === 'SELL' ||
                curPrice < stock.stopLossPrice;
              return (
                <div
                  key={`alert-${stock.id}`}
                  className={`rounded-xl bg-slate-950/90 border p-3.5 flex flex-col md:flex-row md:items-center justify-between gap-3 ${
                    isTrulyBroken ? 'border-rose-500/40' : 'border-amber-500/40'
                  }`}
                >
                  <div className="space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-base font-bold text-white">{stock.name}</span>
                      <span className="text-xs font-mono px-1.5 py-0.5 rounded bg-slate-800 text-slate-300">
                        {stock.symbol}
                      </span>
                      {isTrulyBroken ? (
                        <span className="text-xs px-2 py-0.5 rounded bg-rose-600 text-white font-bold">
                          {stock.decisionRating === 'CONFIRMED_STOP_LOSS' ? '🚨 破線出貨・執行停損' : '🔴 破線警戒'}
                        </span>
                      ) : (
                        <span className="text-xs px-2 py-0.5 rounded bg-amber-600 text-white font-bold">
                          🟠 籌碼調節留意
                        </span>
                      )}
                      <span className="text-xs text-slate-400">
                        現價 <strong className="text-white">${curPrice.toFixed(2)}</strong> / 停損價 <strong className="text-rose-400">${stock.stopLossPrice.toFixed(2)}</strong>
                      </span>
                    </div>
                    {stock.diagnosticNote && (
                      <p className={`text-xs ${isTrulyBroken ? 'text-rose-200/90' : 'text-amber-200/90'}`}>
                        {stock.diagnosticNote}
                      </p>
                    )}
                  </div>

                  <div className="flex items-center gap-2">
                    <button
                      onClick={() => handleOpenCloseModal(stock, 'STOP_LOSS')}
                      className={`px-3 py-1.5 rounded-xl text-white text-xs font-bold transition cursor-pointer flex items-center gap-1 shadow ${
                        isTrulyBroken ? 'bg-rose-600 hover:bg-rose-500' : 'bg-amber-600 hover:bg-amber-500'
                      }`}
                    >
                      <span>{isTrulyBroken ? '🛑 紀律停損平倉' : '✂️ 評估分批調節'}</span>
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        </section>
      )}

      {/* ========================================================================= */}
      {/* 3. 雙分頁切換：📈 持股中部位 (${portfolio.length}) ｜ 📜 已平倉歷史戰績     */}
      {/* ========================================================================= */}
      <div className="flex items-center justify-between border-b border-slate-800 pb-3">
        <div className="flex items-center gap-2">
          <button
            onClick={() => setActiveTab('active')}
            className={`flex items-center gap-2 px-4 py-2.5 rounded-xl text-xs sm:text-sm font-bold transition cursor-pointer ${
              activeTab === 'active'
                ? 'bg-gradient-to-r from-amber-600 to-amber-700 text-white shadow-lg shadow-amber-950/40'
                : 'bg-slate-800/80 text-slate-400 hover:text-white'
            }`}
          >
            <Briefcase className="w-4 h-4" />
            <span>📈 持股中部位 ({portfolio.length})</span>
          </button>

          <button
            onClick={() => setActiveTab('history')}
            className={`flex items-center gap-2 px-4 py-2.5 rounded-xl text-xs sm:text-sm font-bold transition cursor-pointer ${
              activeTab === 'history'
                ? 'bg-gradient-to-r from-indigo-600 to-indigo-700 text-white shadow-lg shadow-indigo-950/40'
                : 'bg-slate-800/80 text-slate-400 hover:text-white'
            }`}
          >
            <FileSpreadsheet className="w-4 h-4" />
            <span>📜 已平倉歷史戰績 ({tradeHistory.length})</span>
          </button>
        </div>

        {/* 快速加入個股表單 (僅在持股分頁顯示) */}
        {activeTab === 'active' && onAddStockBySymbol && (
          <form onSubmit={handleQuickAdd} className="hidden sm:flex items-center gap-1.5">
            <input
              type="text"
              value={quickSymbol}
              onChange={(e) => setQuickSymbol(e.target.value)}
              placeholder="輸入代號或名稱 (例: 2330、台積電、TSMC)"
              className="w-60 bg-slate-900 border border-slate-700 rounded-xl px-3 py-1.5 text-xs text-white placeholder-slate-500 font-sans focus:border-amber-500 focus:outline-none"
            />
            <button
              type="submit"
              disabled={isAdding}
              className="px-3 py-1.5 rounded-xl bg-amber-600 hover:bg-amber-500 text-white text-xs font-bold transition flex items-center gap-1 cursor-pointer disabled:opacity-50"
            >
              <PlusCircle className="w-3.5 h-3.5" />
              <span>{isAdding ? '加入中...' : '加入'}</span>
            </button>
          </form>
        )}
      </div>

      {addError && (
        <div className="p-2.5 rounded-xl bg-rose-950/50 border border-rose-500/40 text-xs text-rose-300">
          {addError}
        </div>
      )}

      {/* ========================================================================= */}
      {/* 4. 分頁內容展示                                                           */}
      {/* ========================================================================= */}

      {/* 分頁 A: 持股中部位清單 */}
      {activeTab === 'active' && (
        <>
          {filteredPortfolio.length === 0 ? (
            <div className="rounded-3xl bg-slate-900/60 border border-slate-800 p-10 text-center space-y-4">
              <Briefcase className="w-12 h-12 text-slate-600 mx-auto" />
              <div>
                <h3 className="text-base font-bold text-white">自選清單目前為空</h3>
                <p className="text-xs text-slate-400 mt-1">
                  您可以透過波段篩選器納入潛力標的，或直接於上方輸入 4 碼代號加入持股追蹤。
                </p>
              </div>
              <button
                onClick={onNavigateToScreener}
                className="px-5 py-2.5 rounded-xl bg-rose-600 hover:bg-rose-500 text-white font-bold text-xs transition cursor-pointer shadow-md"
              >
                前往波段篩選器選股
              </button>
            </div>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              {filteredPortfolio.map((item) => {
                const curPrice = item.currentPrice ?? item.entryPrice;
                const costTotal = item.entryPrice * item.sharesLots * 1000;
                const valTotal = curPrice * item.sharesLots * 1000;
                const feeDiscount = typeof item.feeDiscount === 'number' && !isNaN(item.feeDiscount) ? item.feeDiscount : 60;
                const discountRatio = feeDiscount / 100;
                const buyFee = Math.max(20, Math.round(costTotal * 0.001425 * discountRatio));
                const sellFee = Math.max(20, Math.round(valTotal * 0.001425 * discountRatio));
                const sellTax = Math.round(valTotal * 0.003);
                const feeCostTotal = item.feeCostTotal ?? (buyFee + sellFee + sellTax);
                const grossPL = item.unrealizedPL ?? (valTotal - costTotal);
                const netPL = item.netPL ?? (grossPL - feeCostTotal);
                const grossReturnPct = costTotal > 0 ? Number(((grossPL / costTotal) * 100).toFixed(2)) : 0;
                const netReturnPct = costTotal > 0 ? Number(((netPL / costTotal) * 100).toFixed(2)) : 0;

                // v5.6.2 時間停損提醒：持有滿 15 個交易日且未實現報酬率介於 -2% ~ +2%（僅紀律提示，不觸發自動賣出）
                const holdingCalendarDays = (() => {
                  if (item.entryDate) {
                    const parsed = new Date(item.entryDate).getTime();
                    if (!isNaN(parsed)) {
                      return Math.max(0, Math.floor((Date.now() - parsed) / (1000 * 60 * 60 * 24)));
                    }
                  }
                  return item.holdingTradingDays ?? 0;
                })();
                const holdingDaysForTimeStop = item.holdingTradingDays ?? holdingCalendarDays;
                const isTimeStopStagnant =
                  holdingDaysForTimeStop >= 15 && netReturnPct >= -2 && netReturnPct <= 2;

                // v5.2.0 統一出場規則：動態保本上移 (+8%) 與移動停利 (+15%) 狀態計算
                const exitEval = evaluatePositionExit({
                  entryPrice: item.entryPrice,
                  currentPrice: curPrice,
                  highestPriceSinceEntry: Math.max(
                    item.entryPrice,
                    curPrice,
                    typeof item.highestPriceSinceEntry === 'number' ? item.highestPriceSinceEntry : 0
                  ),
                  initialStopPrice: item.stopLossPrice,
                  holdingTradingDays: item.holdingTradingDays ?? holdingCalendarDays,
                });

                return (
                  <div
                    key={item.id}
                    className="rounded-2xl bg-slate-900 border border-slate-800 p-4 sm:p-5 flex flex-col justify-between space-y-4 shadow-lg hover:border-slate-700 transition"
                  >
                    {/* Header */}
                    <div className="flex items-start justify-between gap-3">
                      <div>
                        <div className="flex flex-wrap items-center gap-2">
                          <h3 className="text-lg font-black text-white">{item.name}</h3>
                          <span className="text-xs font-mono font-bold px-2 py-0.5 rounded bg-slate-800 text-slate-300">
                            {item.symbol}
                          </span>
                          {item.strategyType && (
                            <span className="text-[10px] px-2 py-0.5 rounded bg-indigo-500/15 border border-indigo-500/30 text-indigo-300 font-semibold">
                              {item.strategyType === 'turnaround' ? '低基期轉型' : '動能突破'}
                            </span>
                          )}
                          {exitEval.stopStage === 'BREAKEVEN' && (
                            <span
                              className="text-[10px] px-2 py-0.5 rounded-full border font-bold bg-teal-500/20 border-teal-500/50 text-teal-300"
                              title={exitEval.exitReason || '波段獲利已達 +8%，防守價已自動上移至成本 +0.5% 保本'}
                            >
                              🛡️ 保本防守 {exitEval.effectiveStopPrice}
                            </span>
                          )}
                          {exitEval.stopStage === 'TRAILING' && (
                            <span
                              className="text-[10px] px-2 py-0.5 rounded-full border font-bold bg-purple-500/20 border-purple-500/50 text-purple-300"
                              title={exitEval.exitReason || '波段獲利已達 +15%，已啟動最高點回檔 7% 移動停利防守'}
                            >
                              📈 移動停利 {exitEval.effectiveStopPrice}
                            </span>
                          )}
                          {item.marketStructure && (
                            <>
                              <span
                                className={`text-[10px] px-2 py-0.5 rounded-full border font-bold ${
                                  item.marketStructure.state === 'UPTREND'
                                    ? 'bg-emerald-500/15 border-emerald-500/40 text-emerald-300'
                                    : item.marketStructure.state === 'REVERSAL'
                                    ? 'bg-amber-500/15 border-amber-500/40 text-amber-300'
                                    : item.marketStructure.state === 'BREAKDOWN' ||
                                      item.marketStructure.state === 'DOWNTREND'
                                    ? 'bg-rose-500/20 border-rose-500/50 text-rose-300'
                                    : 'bg-slate-800 border-slate-700 text-slate-300'
                                }`}
                                title={
                                  item.marketStructure.structureSupport !== null
                                    ? `${item.marketStructure.stateLabel}｜結構防守價 L2: $${item.marketStructure.structureSupport}`
                                    : item.marketStructure.stateLabel
                                }
                              >
                                {item.marketStructure.shortTag}
                              </span>
                              {item.marketStructure.weeklyShortTag && (
                                <span
                                  className={`text-[10px] px-2 py-0.5 rounded-full border font-bold ${
                                    item.marketStructure.weeklyStatus === 'BROKEN_OUT'
                                      ? 'bg-rose-500/15 border-rose-500/40 text-rose-300'
                                      : item.marketStructure.weeklyStatus === 'NEAR_HIGH'
                                      ? 'bg-cyan-500/15 border-cyan-500/40 text-cyan-300'
                                      : 'bg-slate-800/80 border-rose-500/30 text-rose-300/90'
                                  }`}
                                  title={
                                    item.marketStructure.prevWeekHigh !== null
                                      ? `上週高點 $${item.marketStructure.prevWeekHigh} (距 ${item.marketStructure.distToPrevWeekHighPct}%)`
                                      : item.marketStructure.weeklyLabel
                                  }
                                >
                                  {item.marketStructure.weeklyShortTag}
                                </span>
                              )}
                            </>
                          )}
                          {item.officialDisposition && (
                            <span
                              className="text-[10px] px-2 py-0.5 rounded-full border font-bold bg-rose-600/25 border-rose-500/60 text-rose-300"
                              title={item.officialDisposition.reason || '官方處置期間（分盤交易、流動性受限）'}
                            >
                              🚨 處置股警戒（{item.officialDisposition.period}）
                            </span>
                          )}
                          {item.dispositionLabel && (
                            <span
                              className={`text-[10px] px-2 py-0.5 rounded-full border font-bold ${
                                item.dispositionLight === 'RED_EXIT'
                                  ? 'bg-rose-500/20 border-rose-500/50 text-rose-300'
                                  : item.dispositionLight === 'YELLOW_TRIM'
                                  ? 'bg-amber-500/20 border-amber-500/50 text-amber-300'
                                  : 'bg-emerald-500/20 border-emerald-500/50 text-emerald-300'
                              }`}
                              title={item.dispositionReason || ''}
                            >
                              {item.dispositionLabel}
                            </span>
                          )}
                        </div>
                        <div className="text-xs text-slate-400 mt-1">
                          建倉日期：{item.entryDate || '未設定'}
                          {item.holdingTradingDays ? ` (持有 ${item.holdingTradingDays} 交易日)` : ''} ｜ 最新現價{' '}
                          <strong className="text-white">${curPrice.toFixed(2)}</strong>
                        </div>
                        {item.dispositionReason && (
                          <div className="text-[11px] text-slate-300 mt-1 leading-snug">
                            📌 {item.dispositionReason}
                          </div>
                        )}
                      </div>

                      {/* 損益金額與百分比 (以扣除手續費與證交稅之實拿淨損益為主，輔以毛損益小字) */}
                      <div className="text-right font-mono">
                        <div
                          className={`text-lg sm:text-xl font-black ${
                            netPL >= 0 ? 'text-rose-400' : 'text-emerald-400'
                          }`}
                        >
                          {netPL >= 0 ? '+' : ''}${Math.round(netPL).toLocaleString()}
                        </div>
                        <div
                          className={`text-xs font-bold ${
                            netReturnPct >= 0 ? 'text-rose-400' : 'text-emerald-400'
                          }`}
                        >
                          實拿淨報酬 {netReturnPct >= 0 ? '+' : ''}{netReturnPct}%
                        </div>
                        <div className="text-[10px] text-slate-400 mt-0.5">
                          毛損益 {grossPL >= 0 ? '+' : ''}${Math.round(grossPL).toLocaleString()} (含預估稅費 -${Math.round(feeCostTotal).toLocaleString()})
                        </div>
                      </div>
                    </div>

                    {/* v5.6.2 時間停損提醒標籤（滿 15 交易日僅紀律提醒，不自動賣出） */}
                    {isTimeStopStagnant && (
                      <div className="px-3 py-2 rounded-xl bg-amber-500/15 border border-amber-500/50 text-amber-200 text-xs font-bold flex items-center gap-2">
                        <span>
                          ⏳ 持有滿 {holdingDaysForTimeStop} {item.holdingTradingDays ? '個交易日' : '天'}仍在成本 ±2% 內盤整（時間停損門檻 15 交易日）・建議評估換股提升資金效率
                        </span>
                      </div>
                    )}

                    {/* 5 項交易參數即時編輯 Grid (成本價, 張數, 手續費折數 %, 停損價, 目標價) */}
                    <div className="bg-slate-950/70 p-3 rounded-xl border border-slate-800/80 space-y-2">
                      <div className="flex items-center justify-between text-[11px] text-slate-400 font-medium border-b border-slate-900 pb-1.5">
                        <span className="flex items-center gap-1 text-slate-300">
                          <DollarSign className="w-3.5 h-3.5 text-amber-400" />
                          <span>部位試算參數 (即時精算手續費低消20元與0.3%證交稅)</span>
                        </span>
                        <span className="text-[10px] text-slate-500 font-mono">
                          市值 ${(valTotal).toLocaleString()}
                        </span>
                      </div>

                      <div className="grid grid-cols-2 sm:grid-cols-5 gap-2 text-xs font-mono">
                        {/* 1. 進場成本價 */}
                        <div className="space-y-1">
                          <label className="text-[10px] text-slate-400 block font-sans">成本價 ($)</label>
                          <input
                            type="number"
                            step="0.05"
                            min="0"
                            value={item.entryPrice}
                            onChange={(e) =>
                              onUpdateItem(item.id, { entryPrice: parseFloat(e.target.value) || 0 })
                            }
                            className="w-full bg-slate-900 border border-slate-700/80 rounded-lg px-2 py-1 text-white font-bold focus:border-amber-500 focus:outline-none text-xs"
                          />
                        </div>

                        {/* 2. 持有張數 */}
                        <div className="space-y-1">
                          <label className="text-[10px] text-slate-400 block font-sans">張數 (張)</label>
                          <input
                            type="number"
                            step="1"
                            min="1"
                            value={item.sharesLots}
                            onChange={(e) =>
                              onUpdateItem(item.id, { sharesLots: parseInt(e.target.value, 10) || 1 })
                            }
                            className="w-full bg-slate-900 border border-slate-700/80 rounded-lg px-2 py-1 text-white font-bold focus:border-amber-500 focus:outline-none text-xs"
                          />
                        </div>

                        {/* 3. 券商折數 */}
                        <div className="space-y-1">
                          <label className="text-[10px] text-amber-300 block font-sans">折數 (%折)</label>
                          <input
                            type="number"
                            step="1"
                            min="0"
                            max="100"
                            value={item.feeDiscount ?? 60}
                            placeholder="60"
                            title="預設60代表6折 (60%)，低消20元"
                            onChange={(e) =>
                              onUpdateItem(item.id, { feeDiscount: parseFloat(e.target.value) || 60 })
                            }
                            className="w-full bg-slate-900 border border-slate-700/80 rounded-lg px-2 py-1 text-amber-300 font-bold focus:border-amber-500 focus:outline-none text-xs"
                          />
                        </div>

                        {/* 4. 停損防守價 */}
                        <div className="space-y-1">
                          <label className="text-[10px] text-rose-400 block font-sans">停損防守 ($)</label>
                          <input
                            type="number"
                            step="0.05"
                            min="0"
                            value={item.stopLossPrice}
                            onChange={(e) =>
                              onUpdateItem(item.id, { stopLossPrice: parseFloat(e.target.value) || 0 })
                            }
                            className="w-full bg-slate-900 border border-rose-900/60 rounded-lg px-2 py-1 text-rose-300 font-bold focus:border-rose-500 focus:outline-none text-xs"
                          />
                        </div>

                        {/* 5. 目標獲利價 */}
                        <div className="space-y-1 col-span-2 sm:col-span-1">
                          <label className="text-[10px] text-emerald-400 block font-sans">目標價 ($)</label>
                          <input
                            type="number"
                            step="0.05"
                            min="0"
                            value={item.targetPrice || ''}
                            placeholder="未設定"
                            onChange={(e) =>
                              onUpdateItem(item.id, { targetPrice: parseFloat(e.target.value) || 0 })
                            }
                            className="w-full bg-slate-900 border border-emerald-900/60 rounded-lg px-2 py-1 text-emerald-300 font-bold focus:border-emerald-500 focus:outline-none text-xs"
                          />
                        </div>
                      </div>
                    </div>

                    {/* 均線快速對齊按鈕 */}
                    <div className="flex flex-wrap items-center justify-between gap-2 pt-1 text-xs">
                      <div className="flex items-center gap-1.5">
                        {item.ma20 !== undefined && item.ma20 > 0 && (
                          <button
                            type="button"
                            onClick={() =>
                              onUpdateItem(item.id, {
                                stopLossPrice: Number(item.ma20?.toFixed(1)),
                              })
                            }
                            className="px-2 py-0.5 rounded bg-blue-500/15 hover:bg-blue-500/25 border border-blue-500/30 text-[10px] font-mono text-blue-300 font-bold transition cursor-pointer"
                            title={`一鍵對齊 20MA 防守價 $${item.ma20.toFixed(1)}`}
                          >
                            ⚡ 對齊 20MA (${item.ma20.toFixed(1)})
                          </button>
                        )}
                        {netReturnPct > 10 && item.ma10 !== undefined && item.ma10 > 0 && (
                          <button
                            type="button"
                            onClick={() =>
                              onUpdateItem(item.id, {
                                stopLossPrice: Number(item.ma10?.toFixed(1)),
                              })
                            }
                            className="px-2 py-0.5 rounded bg-amber-500/15 hover:bg-amber-500/25 border border-amber-500/30 text-[10px] font-mono text-amber-300 font-bold transition cursor-pointer"
                            title={`淨報酬率破10%！一鍵對齊 10MA 鎖利 $${item.ma10.toFixed(1)}`}
                          >
                            🔥 鎖利 10MA (${item.ma10.toFixed(1)})
                          </button>
                        )}
                      </div>

                      {item.notes && (
                        <span className="text-[11px] text-slate-500 truncate max-w-[150px]">
                          {item.notes}
                        </span>
                      )}
                    </div>

                    {/* Card Actions: 🎯 停利平倉 | 🛑 停損平倉 | 📊 主力分點 | 🗑️ 移除 */}
                    <div className="pt-3 border-t border-slate-800/80 flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <button
                          onClick={() => handleOpenAddPositionModal(item)}
                          className="px-3 py-1.5 rounded-xl bg-indigo-600/20 hover:bg-indigo-600 border border-indigo-500/40 text-indigo-300 hover:text-white text-xs font-bold transition cursor-pointer flex items-center gap-1 shadow-sm"
                          title="逢回加碼買進，自動加權重算平均成本與稅費"
                        >
                          <Plus className="w-3.5 h-3.5" />
                          <span>➕ 加碼買進</span>
                        </button>

                        <button
                          onClick={() => handleOpenCloseModal(item, 'TAKE_PROFIT')}
                          className="px-3 py-1.5 rounded-xl bg-emerald-600/20 hover:bg-emerald-600 border border-emerald-500/40 text-emerald-300 hover:text-white text-xs font-bold transition cursor-pointer flex items-center gap-1 shadow-sm"
                          title="獲利達標，記錄平倉至交易日記"
                        >
                          <Target className="w-3.5 h-3.5" />
                          <span>🎯 停利平倉</span>
                        </button>

                        <button
                          onClick={() => handleOpenCloseModal(item, 'STOP_LOSS')}
                          className="px-3 py-1.5 rounded-xl bg-rose-600/20 hover:bg-rose-600 border border-rose-500/40 text-rose-300 hover:text-white text-xs font-bold transition cursor-pointer flex items-center gap-1 shadow-sm"
                          title="破線出場，記錄平倉虧損至交易日記"
                        >
                          <ShieldAlert className="w-3.5 h-3.5" />
                          <span>🛑 停損平倉</span>
                        </button>
                      </div>

                      <div className="flex items-center gap-2">
                        <button
                          onClick={() => onOpenStockDetail?.(item.symbol)}
                          className="p-1.5 px-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-indigo-300 text-xs font-bold border border-slate-700 transition cursor-pointer flex items-center gap-1"
                          title="查看主力分點籌碼"
                        >
                          <Building2 className="w-3.5 h-3.5" />
                          <span className="hidden sm:inline">主力分點</span>
                        </button>

                        <button
                          onClick={() => onRemoveItem(item.id)}
                          className="p-1.5 px-2 rounded-xl bg-slate-800/80 hover:bg-rose-500/20 text-slate-400 hover:text-rose-400 border border-slate-700/60 text-xs transition cursor-pointer"
                          title="單純從自選移除 (不記入已實現損益)"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </>
      )}

      {/* 分頁 B: 已平倉歷史戰績 (Trade Diary Table) */}
      {activeTab === 'history' && (
        <div className="space-y-5">
          {/* v5.0.0 📊 量化實測復盤統計面板 */}
          <section className="rounded-3xl bg-gradient-to-br from-slate-900 via-slate-900 to-slate-950 border border-indigo-500/30 p-5 sm:p-6 shadow-xl space-y-4">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
              <div>
                <h3 className="text-base sm:text-lg font-black text-white flex items-center gap-2">
                  <span>📊 量化實測復盤統計</span>
                </h3>
                <p className="text-xs text-slate-400 mt-0.5">
                  追蹤 30 筆實單基準樣本，拆解策略勝率與多空大盤出手表現
                </p>
              </div>
              <div className="text-xs font-mono font-bold">
                {quantReviewStats.isThresholdMet ? (
                  <span className="px-3 py-1 rounded-full bg-emerald-500/15 border border-emerald-500/40 text-emerald-300">
                    ✅ 已達 30 筆策略驗證門檻
                  </span>
                ) : (
                  <span className="px-3 py-1 rounded-full bg-indigo-500/15 border border-indigo-500/40 text-indigo-300">
                    實測進度：{quantReviewStats.totalCount} / 30 筆
                  </span>
                )}
              </div>
            </div>

            {/* 實測進度條 */}
            <div className="space-y-1.5">
              <div className="flex items-center justify-between text-xs font-mono">
                <span className="text-slate-300 font-bold">
                  實測進度：{quantReviewStats.totalCount} / 30 筆
                </span>
                <span className={quantReviewStats.isThresholdMet ? 'text-emerald-400 font-bold' : 'text-slate-400'}>
                  {quantReviewStats.isThresholdMet
                    ? '✅ 已達 30 筆策略驗證門檻'
                    : `已完成 ${quantReviewStats.progressPct}%（尚差 ${Math.max(0, 30 - quantReviewStats.totalCount)} 筆）`}
                </span>
              </div>
              <div className="w-full h-2.5 rounded-full bg-slate-950 border border-slate-800 overflow-hidden">
                <div
                  className={`h-full rounded-full transition-all duration-300 ${
                    quantReviewStats.isThresholdMet
                      ? 'bg-gradient-to-r from-emerald-500 to-teal-400'
                      : 'bg-gradient-to-r from-indigo-500 via-sky-500 to-emerald-400'
                  }`}
                  style={{ width: `${quantReviewStats.progressPct}%` }}
                />
              </div>
            </div>

            {/* 兩組關鍵對比（手機 1 欄、桌機 2 欄） */}
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3.5">
              {/* 對比 1：依策略拆解 */}
              <div className="p-4 rounded-2xl bg-slate-950/85 border border-slate-800 space-y-2.5">
                <div className="text-xs font-bold text-slate-300 border-b border-slate-800/80 pb-1.5">
                  依策略拆解
                </div>
                <div className="space-y-2 text-xs font-mono">
                  <div className="flex items-center justify-between gap-2 p-2.5 rounded-xl bg-slate-900/90 border border-slate-800/70">
                    <span className="font-sans font-bold text-rose-300 whitespace-nowrap">強勢動能</span>
                    <div className="flex items-center gap-3 text-right">
                      <span className="text-slate-300">{quantReviewStats.byStrategy.momentum.count} 筆</span>
                      <span className="text-amber-300 font-bold">
                        勝率 {quantReviewStats.byStrategy.momentum.winRate}%
                      </span>
                      <span
                        className={`font-black ${
                          quantReviewStats.byStrategy.momentum.netPL >= 0 ? 'text-rose-400' : 'text-emerald-400'
                        }`}
                      >
                        {quantReviewStats.byStrategy.momentum.netPL >= 0 ? '+' : ''}$
                        {Math.round(quantReviewStats.byStrategy.momentum.netPL).toLocaleString()}
                      </span>
                    </div>
                  </div>
                  <div className="flex items-center justify-between gap-2 p-2.5 rounded-xl bg-slate-900/90 border border-slate-800/70">
                    <span className="font-sans font-bold text-indigo-300 whitespace-nowrap">低基期轉型</span>
                    <div className="flex items-center gap-3 text-right">
                      <span className="text-slate-300">{quantReviewStats.byStrategy.turnaround.count} 筆</span>
                      <span className="text-amber-300 font-bold">
                        勝率 {quantReviewStats.byStrategy.turnaround.winRate}%
                      </span>
                      <span
                        className={`font-black ${
                          quantReviewStats.byStrategy.turnaround.netPL >= 0 ? 'text-rose-400' : 'text-emerald-400'
                        }`}
                      >
                        {quantReviewStats.byStrategy.turnaround.netPL >= 0 ? '+' : ''}$
                        {Math.round(quantReviewStats.byStrategy.turnaround.netPL).toLocaleString()}
                      </span>
                    </div>
                  </div>
                </div>
              </div>

              {/* 對比 2：依進場大盤拆解 */}
              <div className="p-4 rounded-2xl bg-slate-950/85 border border-slate-800 space-y-2.5">
                <div className="text-xs font-bold text-slate-300 border-b border-slate-800/80 pb-1.5">
                  依進場大盤拆解
                </div>
                <div className="space-y-2 text-xs font-mono">
                  <div className="flex items-center justify-between gap-2 p-2.5 rounded-xl bg-slate-900/90 border border-slate-800/70">
                    <span className="font-sans font-bold text-emerald-300 whitespace-nowrap">多頭盤出手</span>
                    <div className="flex items-center gap-3 text-right">
                      <span className="text-slate-300">{quantReviewStats.byMarket.bull.count} 筆</span>
                      <span className="text-amber-300 font-bold">
                        勝率 {quantReviewStats.byMarket.bull.winRate}%
                      </span>
                      <span
                        className={`font-black ${
                          quantReviewStats.byMarket.bull.netPL >= 0 ? 'text-rose-400' : 'text-emerald-400'
                        }`}
                      >
                        {quantReviewStats.byMarket.bull.netPL >= 0 ? '+' : ''}$
                        {Math.round(quantReviewStats.byMarket.bull.netPL).toLocaleString()}
                      </span>
                    </div>
                  </div>
                  <div className="flex items-center justify-between gap-2 p-2.5 rounded-xl bg-slate-900/90 border border-slate-800/70">
                    <span className="font-sans font-bold text-rose-300 whitespace-nowrap">空頭盤出手</span>
                    <div className="flex items-center gap-3 text-right">
                      <span className="text-slate-300">{quantReviewStats.byMarket.bear.count} 筆</span>
                      <span className="text-amber-300 font-bold">
                        勝率 {quantReviewStats.byMarket.bear.winRate}%
                      </span>
                      <span
                        className={`font-black ${
                          quantReviewStats.byMarket.bear.netPL >= 0 ? 'text-rose-400' : 'text-emerald-400'
                        }`}
                      >
                        {quantReviewStats.byMarket.bear.netPL >= 0 ? '+' : ''}$
                        {Math.round(quantReviewStats.byMarket.bear.netPL).toLocaleString()}
                      </span>
                    </div>
                  </div>
                  {quantReviewStats.byMarket.untagged.count > 0 && (
                    <div className="flex items-center justify-between gap-2 px-2.5 py-2 rounded-xl bg-slate-900/50 border border-slate-800/50 text-slate-400">
                      <span className="font-sans font-semibold whitespace-nowrap">未標記舊紀錄</span>
                      <div className="flex items-center gap-3 text-right">
                        <span>{quantReviewStats.byMarket.untagged.count} 筆</span>
                        <span>勝率 {quantReviewStats.byMarket.untagged.winRate}%</span>
                        <span
                          className={`font-bold ${
                            quantReviewStats.byMarket.untagged.netPL >= 0 ? 'text-rose-400/90' : 'text-emerald-400/90'
                          }`}
                        >
                          {quantReviewStats.byMarket.untagged.netPL >= 0 ? '+' : ''}$
                          {Math.round(quantReviewStats.byMarket.untagged.netPL).toLocaleString()}
                        </span>
                      </div>
                    </div>
                  )}
                </div>
              </div>
            </div>
          </section>

          <section className="rounded-3xl bg-slate-900 border border-slate-800 p-5 sm:p-6 shadow-xl space-y-4">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-3 border-b border-slate-800">
              <div>
                <h3 className="text-base sm:text-lg font-black text-white flex items-center gap-2">
                  <FileSpreadsheet className="w-5 h-5 text-indigo-400" />
                  已平倉波段歷史戰績表
                </h3>
              <p className="text-xs text-slate-400 mt-0.5">
                完整記錄每一筆交易的進出場價位、持有天數、已實現金額與出場紀律
              </p>
            </div>

            <div className="text-xs font-mono text-slate-400 bg-slate-950 px-3 py-1.5 rounded-xl border border-slate-800">
              累計已實現淨損益：
              <strong
                className={`ml-1 text-sm ${
                  historyMetrics.totalRealizedPL >= 0 ? 'text-rose-400' : 'text-emerald-400'
                }`}
              >
                {historyMetrics.totalRealizedPL >= 0 ? '+' : ''}${Math.round(historyMetrics.totalRealizedPL).toLocaleString()} TWD
              </strong>
            </div>
          </div>

          {tradeHistory.length === 0 ? (
            <div className="py-12 text-center space-y-3 text-slate-400">
              <Trophy className="w-12 h-12 text-slate-600 mx-auto" />
              <p className="text-sm font-bold text-white">尚無歷史平倉紀錄</p>
              <p className="text-xs max-w-md mx-auto">
                當您在持股部位卡片上點擊「🎯 停利平倉」或「🛑 停損平倉」時，將自動在此歸檔計算生涯勝率。
              </p>
            </div>
          ) : (
            <>
              {/* 桌機版：原表格加上 whitespace-nowrap 防止中文字與日期直排斷行 */}
              <div className="hidden md:block overflow-x-auto">
                <table className="w-full text-left text-xs font-mono">
                  <thead className="bg-slate-950 text-slate-400 border-b border-slate-800 text-[11px]">
                    <tr>
                      <th className="py-3 px-3 whitespace-nowrap">標的名稱</th>
                      <th className="py-3 px-3 whitespace-nowrap">策略 / 標籤</th>
                      <th className="py-3 px-3 whitespace-nowrap">進場 ~ 平倉日</th>
                      <th className="py-3 px-3 text-right whitespace-nowrap">進場價</th>
                      <th className="py-3 px-3 text-right whitespace-nowrap">出場價</th>
                      <th className="py-3 px-3 text-center whitespace-nowrap">張數</th>
                      <th className="py-3 px-3 text-center whitespace-nowrap">持有天數</th>
                      <th className="py-3 px-3 text-right whitespace-nowrap">已實現損益 (TWD)</th>
                      <th className="py-3 px-3 text-right whitespace-nowrap">報酬率 %</th>
                      <th className="py-3 px-3 text-center whitespace-nowrap">操作</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-800/60">
                    {tradeHistory.map((t) => (
                      <tr key={t.id} className="hover:bg-slate-850/50 transition">
                        <td className="py-3 px-3 whitespace-nowrap">
                          <div className="font-bold text-white text-sm">{t.name}</div>
                          <div className="text-[11px] text-slate-400">{t.symbol}</div>
                        </td>
                        <td className="py-3 px-3 whitespace-nowrap">
                          <span
                            className={`px-2 py-0.5 rounded-full text-[10px] font-bold border whitespace-nowrap ${
                              t.exitType === 'TAKE_PROFIT'
                                ? 'bg-emerald-500/15 border-emerald-500/40 text-emerald-300'
                                : 'bg-rose-500/15 border-rose-500/40 text-rose-300'
                            }`}
                          >
                            {t.exitType === 'TAKE_PROFIT' ? '🎯 達標停利' : '🛑 紀律停損'}
                          </span>
                        </td>
                        <td className="py-3 px-3 text-slate-300 text-[11px] whitespace-nowrap">
                          <div>{t.entryDate || '-'}</div>
                          <div className="text-slate-500">至 {t.exitDate}</div>
                        </td>
                        <td className="py-3 px-3 text-right font-bold text-slate-300 whitespace-nowrap">
                          ${t.entryPrice.toFixed(2)}
                        </td>
                        <td className="py-3 px-3 text-right font-bold text-white whitespace-nowrap">
                          ${t.exitPrice.toFixed(2)}
                        </td>
                        <td className="py-3 px-3 text-center text-slate-300 whitespace-nowrap">
                          {t.sharesLots} 張
                        </td>
                        <td className="py-3 px-3 text-center text-slate-400 whitespace-nowrap">
                          {t.holdingDays} 天
                        </td>
                        <td
                          className={`py-3 px-3 text-right font-black text-sm whitespace-nowrap ${
                            t.realizedPL >= 0 ? 'text-rose-400' : 'text-emerald-400'
                          }`}
                        >
                          {t.realizedPL >= 0 ? '+' : ''}${Math.round(t.realizedPL).toLocaleString()}
                        </td>
                        <td
                          className={`py-3 px-3 text-right font-bold whitespace-nowrap ${
                            t.returnPct >= 0 ? 'text-rose-400' : 'text-emerald-400'
                          }`}
                        >
                          {t.returnPct >= 0 ? '+' : ''}{t.returnPct}%
                        </td>
                        <td className="py-3 px-3 text-center whitespace-nowrap">
                          {onDeleteTradeRecord && (
                            <button
                              onClick={() => onDeleteTradeRecord(t.id)}
                              className="p-1 rounded bg-slate-800 hover:bg-rose-500/20 text-slate-500 hover:text-rose-400 transition cursor-pointer"
                              title="刪除此平倉紀錄"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              {/* 手機版：垂直深色卡片列表，避免窄螢幕表格斷行跑版 */}
              <div className="block md:hidden space-y-3">
                {tradeHistory.map((t) => (
                  <div
                    key={t.id}
                    className="p-4 rounded-2xl bg-slate-950/90 border border-slate-800 space-y-3 shadow-md"
                  >
                    {/* 第一行：左側標的名稱+代號+出場徽章，右側已實現淨損益+報酬率 */}
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0 space-y-1">
                        <div className="flex items-center gap-1.5 flex-wrap">
                          <span className="font-black text-white text-sm whitespace-nowrap">{t.name}</span>
                          <span className="font-mono text-[11px] px-1.5 py-0.5 rounded bg-slate-800 text-slate-300 font-bold whitespace-nowrap">
                            {t.symbol}
                          </span>
                        </div>
                        <span
                          className={`inline-block px-2 py-0.5 rounded-full text-[10px] font-bold border whitespace-nowrap ${
                            t.exitType === 'TAKE_PROFIT'
                              ? 'bg-emerald-500/15 border-emerald-500/40 text-emerald-300'
                              : 'bg-rose-500/15 border-rose-500/40 text-rose-300'
                          }`}
                        >
                          {t.exitType === 'TAKE_PROFIT' ? '🎯 達標停利' : '🛑 紀律停損'}
                        </span>
                      </div>

                      <div className="flex items-start gap-2 flex-shrink-0">
                        <div className="text-right font-mono">
                          <div
                            className={`text-base font-black whitespace-nowrap ${
                              t.realizedPL >= 0 ? 'text-rose-400' : 'text-emerald-400'
                            }`}
                          >
                            {t.realizedPL >= 0 ? '+' : ''}${Math.round(t.realizedPL).toLocaleString()}
                          </div>
                          <div
                            className={`text-xs font-bold whitespace-nowrap ${
                              t.returnPct >= 0 ? 'text-rose-400' : 'text-emerald-400'
                            }`}
                          >
                            {t.returnPct >= 0 ? '+' : ''}{t.returnPct}%
                          </div>
                        </div>

                        {onDeleteTradeRecord && (
                          <button
                            onClick={() => onDeleteTradeRecord(t.id)}
                            className="p-1.5 rounded-lg bg-slate-900 hover:bg-rose-500/20 text-slate-500 hover:text-rose-400 border border-slate-800 transition cursor-pointer flex-shrink-0"
                            title="刪除此平倉紀錄"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        )}
                      </div>
                    </div>

                    {/* 第二行：進場價→出場價、張數與持有天數、進場～平倉日期 */}
                    <div className="grid grid-cols-2 gap-2 pt-2.5 border-t border-slate-800/80 text-[11px] font-mono">
                      <div className="p-2 rounded-xl bg-slate-900/90 border border-slate-800/70">
                        <div className="text-[10px] text-slate-500 font-sans mb-0.5 whitespace-nowrap">進場 → 出場價</div>
                        <div className="text-white font-bold whitespace-nowrap">
                          ${t.entryPrice.toFixed(1)} → ${t.exitPrice.toFixed(1)}
                        </div>
                      </div>

                      <div className="p-2 rounded-xl bg-slate-900/90 border border-slate-800/70">
                        <div className="text-[10px] text-slate-500 font-sans mb-0.5 whitespace-nowrap">張數 / 持有天數</div>
                        <div className="text-slate-200 font-bold whitespace-nowrap">
                          {t.sharesLots} 張 · {t.holdingDays} 天
                        </div>
                      </div>

                      <div className="col-span-2 px-2.5 py-1.5 rounded-xl bg-slate-900/70 border border-slate-800/60 flex items-center justify-between gap-2">
                        <span className="text-[10px] text-slate-500 font-sans whitespace-nowrap">進場 ~ 平倉日</span>
                        <span className="text-slate-300 whitespace-nowrap">
                          {t.entryDate || '-'} ~ {t.exitDate}
                        </span>
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            </>
          )}
        </section>
        </div>
      )}

      {/* ========================================================================= */}
      {/* 5. MODAL: 修改初始本金對話框 (Edit Initial Capital Modal)                 */}
      {/* ========================================================================= */}
      {isCapitalModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/80 backdrop-blur-sm animate-fadeIn">
          <div className="w-full max-w-sm rounded-3xl bg-slate-900 border border-slate-750 p-6 shadow-2xl space-y-4">
            <div className="flex items-center justify-between pb-2 border-b border-slate-800">
              <h3 className="text-base font-bold text-white flex items-center gap-2">
                <Edit3 className="w-4 h-4 text-amber-400" />
                設定初始本金金額
              </h3>
              <button
                onClick={() => setIsCapitalModalOpen(false)}
                className="p-1 rounded-lg text-slate-400 hover:text-white transition cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form onSubmit={handleSaveCapital} className="space-y-4">
              <div>
                <label className="text-xs text-slate-400 block mb-1">
                  請輸入您的初始操作本金 (TWD)
                </label>
                <input
                  type="number"
                  step="10000"
                  value={capitalInput}
                  onChange={(e) => setCapitalInput(e.target.value)}
                  className="w-full bg-slate-950 border border-slate-700 rounded-xl px-3 py-2 text-white font-mono font-bold focus:border-amber-500 focus:outline-none"
                  placeholder="例: 1000000"
                  required
                />
                <p className="text-[11px] text-slate-500 mt-1">
                  將以此本金計算全帳戶資產總淨值與報酬率 %
                </p>
              </div>

              <div className="flex items-center justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setIsCapitalModalOpen(false)}
                  className="px-4 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs font-bold transition cursor-pointer"
                >
                  取消
                </button>
                <button
                  type="submit"
                  className="px-4 py-2 rounded-xl bg-amber-600 hover:bg-amber-500 text-white text-xs font-bold transition cursor-pointer shadow-md"
                >
                  確認儲存
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* ========================================================================= */}
      {/* 6. MODAL: 平倉確認對話框 (Close Position Confirm Modal)                   */}
      {/* ========================================================================= */}
      {closingStock && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/80 backdrop-blur-sm animate-fadeIn">
          <div className="w-full max-w-md rounded-3xl bg-slate-900 border border-slate-750 p-6 shadow-2xl space-y-4">
            <div className="flex items-center justify-between pb-3 border-b border-slate-800">
              <div className="flex items-center gap-2">
                {closeType === 'TAKE_PROFIT' ? (
                  <Target className="w-5 h-5 text-emerald-400" />
                ) : (
                  <ShieldAlert className="w-5 h-5 text-rose-400" />
                )}
                <h3 className="text-base font-bold text-white">
                  {closeType === 'TAKE_PROFIT' ? '🎯 停利平倉確認' : '🛑 停損平倉確認'}
                </h3>
              </div>
              <button
                onClick={() => setClosingStock(null)}
                className="p-1 rounded-lg text-slate-400 hover:text-white transition cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-3 rounded-2xl bg-slate-950/80 border border-slate-800 space-y-2 text-xs font-mono">
              <div className="flex justify-between">
                <span className="text-slate-400">股票標的</span>
                <span className="text-white font-bold">{closingStock.name} ({closingStock.symbol})</span>
              </div>
              <div className="flex justify-between">
                <span className="text-slate-400">原始成本</span>
                <span className="text-slate-200 font-bold">${closingStock.entryPrice.toFixed(2)}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-slate-400">最新現價</span>
                <span className="text-white font-bold">${(closingStock.currentPrice ?? closingStock.entryPrice).toFixed(2)}</span>
              </div>
            </div>

            <div className="space-y-3">
              <div>
                <label className="text-xs text-slate-400 block mb-1">
                  平倉賣出成交價 (TWD)
                </label>
                <input
                  type="number"
                  step="0.05"
                  value={closePrice}
                  onChange={(e) => setClosePrice(parseFloat(e.target.value) || 0)}
                  className="w-full bg-slate-950 border border-slate-700 rounded-xl px-3 py-2 text-white font-mono font-bold focus:border-indigo-500 focus:outline-none"
                />
              </div>

              <div>
                <label className="text-xs text-slate-400 block mb-1">
                  平倉賣出張數 (張，最大 {closingStock.sharesLots} 張)
                </label>
                <input
                  type="number"
                  step="0.1"
                  min="0.1"
                  max={closingStock.sharesLots}
                  value={closeLots}
                  onChange={(e) => {
                    const rawVal = parseFloat(e.target.value);
                    if (isNaN(rawVal)) {
                      setCloseLots(0);
                    } else if (rawVal > closingStock.sharesLots) {
                      setCloseLots(closingStock.sharesLots);
                    } else {
                      setCloseLots(Math.max(0, rawVal));
                    }
                  }}
                  className="w-full bg-slate-950 border border-slate-700 rounded-xl px-3 py-2 text-white font-mono font-bold focus:border-indigo-500 focus:outline-none"
                />
                {closeLots > 0 && closeLots < closingStock.sharesLots && (
                  <p className="text-[11px] text-amber-300 mt-1 font-mono">
                    💡 分批平倉：平倉 {closeLots} 張，剩餘 {(closingStock.sharesLots - closeLots).toFixed(1)} 張繼續保留於自選持股中。
                  </p>
                )}
              </div>

              <div>
                <label className="text-xs text-slate-400 block mb-1">
                  交易日記備註
                </label>
                <input
                  type="text"
                  value={closeNote}
                  onChange={(e) => setCloseNote(e.target.value)}
                  className="w-full bg-slate-950 border border-slate-700 rounded-xl px-3 py-2 text-xs text-white placeholder-slate-500 focus:border-indigo-500 focus:outline-none"
                  placeholder="例: 達標停利 / 跌破20MA紀律停損"
                />
              </div>

              {/* 預估試算損益 (精算扣除手續費低消20元與0.3%證交稅) */}
              {(() => {
                const lots = closeLots > 0 ? closeLots : closingStock.sharesLots;
                const costAmt = closingStock.entryPrice * lots * 1000;
                const exitAmt = closePrice * lots * 1000;
                const feeDiscount = typeof closingStock.feeDiscount === 'number' && !isNaN(closingStock.feeDiscount) ? closingStock.feeDiscount : 60;
                const discountRatio = feeDiscount / 100;
                const buyFee = Math.max(20, Math.round(costAmt * 0.001425 * discountRatio));
                const sellFee = Math.max(20, Math.round(exitAmt * 0.001425 * discountRatio));
                const sellTax = Math.round(exitAmt * 0.003);
                const totalFees = buyFee + sellFee + sellTax;
                const grossPL = exitAmt - costAmt;
                const netPL = grossPL - totalFees;
                const netReturnPct = costAmt > 0 ? Number(((netPL / costAmt) * 100).toFixed(2)) : 0;

                return (
                  <div className="p-3 rounded-xl bg-slate-950 border border-slate-800 text-xs font-mono space-y-1.5">
                    <div className="flex items-center justify-between">
                      <span className="text-slate-400">試算實拿淨損益：</span>
                      <span
                        className={`text-base font-black ${
                          netPL >= 0 ? 'text-rose-400' : 'text-emerald-400'
                        }`}
                      >
                        {netPL >= 0 ? '+' : ''}${Math.round(netPL).toLocaleString()} TWD
                        {' '}({netReturnPct >= 0 ? '+' : ''}{netReturnPct}%)
                      </span>
                    </div>
                    <div className="text-[11px] text-slate-400 flex items-center justify-between border-t border-slate-900 pt-1">
                      <span>毛損益: {grossPL >= 0 ? '+' : ''}${Math.round(grossPL).toLocaleString()}</span>
                      <span>預估稅費: -${Math.round(totalFees).toLocaleString()} ({feeDiscount}折手續費+0.3%稅)</span>
                    </div>
                  </div>
                );
              })()}
            </div>

            <div className="flex items-center justify-end gap-2.5 pt-2">
              <button
                type="button"
                onClick={() => setClosingStock(null)}
                className="px-4 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs font-bold transition cursor-pointer"
              >
                取消
              </button>
              <button
                type="button"
                onClick={handleConfirmClose}
                className={`px-4 py-2 rounded-xl text-white text-xs font-bold transition cursor-pointer shadow-md ${
                  closeType === 'TAKE_PROFIT'
                    ? 'bg-emerald-600 hover:bg-emerald-500'
                    : 'bg-rose-600 hover:bg-rose-500'
                }`}
              >
                {closeLots > 0 && closeLots < closingStock.sharesLots
                  ? `確認分批平倉 ${closeLots} 張（剩餘 ${(closingStock.sharesLots - closeLots).toFixed(1)} 張）`
                  : '確認平倉並存入交易日記'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ========================================================================= */}
      {/* 7. MODAL: ➕ 加碼買進對話框 (Add Position Modal)                          */}
      {/* ========================================================================= */}
      {addingStock && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/80 backdrop-blur-sm animate-fadeIn">
          <div className="w-full max-w-md rounded-3xl bg-slate-900 border border-indigo-500/40 p-6 shadow-2xl space-y-4">
            <div className="flex items-center justify-between pb-3 border-b border-slate-800">
              <div className="flex items-center gap-2">
                <Plus className="w-5 h-5 text-indigo-400" />
                <h3 className="text-base font-bold text-white">
                  ➕ 持股加碼買進確認
                </h3>
              </div>
              <button
                onClick={() => setAddingStock(null)}
                className="p-1 rounded-lg text-slate-400 hover:text-white transition cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-3 rounded-2xl bg-slate-950/80 border border-slate-800 space-y-2 text-xs font-mono">
              <div className="flex justify-between">
                <span className="text-slate-400">股票標的</span>
                <span className="text-white font-bold">{addingStock.name} ({addingStock.symbol})</span>
              </div>
              <div className="flex justify-between">
                <span className="text-slate-400">目前持股部位</span>
                <span className="text-slate-200 font-bold">{addingStock.sharesLots} 張 @ ${addingStock.entryPrice.toFixed(2)}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-slate-400">最新即時現價</span>
                <span className="text-indigo-300 font-bold">${(addingStock.currentPrice ?? addingStock.entryPrice).toFixed(2)}</span>
              </div>
            </div>

            <div className="space-y-3">
              <div>
                <label className="text-xs text-slate-400 block mb-1">
                  加碼買進價格 (TWD)
                </label>
                <input
                  type="number"
                  step="0.05"
                  value={addPrice}
                  onChange={(e) => setAddPrice(parseFloat(e.target.value) || 0)}
                  className="w-full bg-slate-950 border border-slate-700 rounded-xl px-3 py-2 text-white font-mono font-bold focus:border-indigo-500 focus:outline-none"
                />
              </div>

              <div>
                <label className="text-xs text-slate-400 block mb-1">
                  加碼買進張數 (張)
                </label>
                <input
                  type="number"
                  step="1"
                  min="1"
                  value={addLots}
                  onChange={(e) => setAddLots(Math.max(1, parseInt(e.target.value, 10) || 1))}
                  className="w-full bg-slate-950 border border-slate-700 rounded-xl px-3 py-2 text-white font-mono font-bold focus:border-indigo-500 focus:outline-none"
                />
              </div>

              <div>
                <label className="text-xs text-slate-400 block mb-1">
                  加碼備註 (選填)
                </label>
                <input
                  type="text"
                  value={addNote}
                  onChange={(e) => setAddNote(e.target.value)}
                  className="w-full bg-slate-950 border border-slate-700 rounded-xl px-3 py-2 text-xs text-white placeholder-slate-500 focus:border-indigo-500 focus:outline-none"
                  placeholder="例: 回測5MA加碼 / 突破爆量加碼"
                />
              </div>

              {/* 即時試算加權平均成本與交割金額 */}
              {(() => {
                const oldShares = addingStock.sharesLots;
                const oldEntryPrice = addingStock.entryPrice;
                const newShares = oldShares + addLots;
                const newEntryPrice = Number(
                  ((oldEntryPrice * oldShares + addPrice * addLots) / newShares).toFixed(2)
                );
                const addCostAmt = addPrice * addLots * 1000;
                const feeDiscount =
                  typeof addingStock.feeDiscount === 'number' && !isNaN(addingStock.feeDiscount)
                    ? addingStock.feeDiscount
                    : 60;
                const discountRatio = feeDiscount / 100;
                const buyFee = Math.max(20, Math.round(addCostAmt * 0.001425 * discountRatio));
                const totalSettlement = addCostAmt + buyFee;

                return (
                  <div className="p-3 rounded-xl bg-slate-950 border border-slate-800 text-xs font-mono space-y-1.5">
                    <div className="flex items-center justify-between">
                      <span className="text-slate-400">加碼後總持股：</span>
                      <span className="text-white font-bold">{newShares} 張 (原 {oldShares} + 加碼 {addLots})</span>
                    </div>
                    <div className="flex items-center justify-between">
                      <span className="text-slate-400">加碼後平均成本：</span>
                      <span className="text-indigo-400 font-black text-sm">
                        ${newEntryPrice.toFixed(2)} TWD
                      </span>
                    </div>
                    <div className="text-[11px] text-slate-400 flex items-center justify-between border-t border-slate-900 pt-1">
                      <span>預估交割扣款: ${Math.round(totalSettlement).toLocaleString()}</span>
                      <span>含手續費: ${buyFee} ({feeDiscount}折)</span>
                    </div>
                  </div>
                );
              })()}
            </div>

            <div className="flex items-center justify-end gap-2.5 pt-2">
              <button
                type="button"
                onClick={() => setAddingStock(null)}
                className="px-4 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs font-bold transition cursor-pointer"
              >
                取消
              </button>
              <button
                type="button"
                onClick={handleConfirmAddPosition}
                className="px-4 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-bold transition cursor-pointer shadow-md"
              >
                確認加碼買進
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
