import React, { useState, useEffect, useMemo } from 'react';
import {
  X,
  Sparkles,
  TrendingUp,
  TrendingDown,
  ShieldAlert,
  BarChart3,
  DollarSign,
  Activity,
  Layers,
  Building2,
  Calendar,
  AlertTriangle,
  CheckCircle2,
  Check,
  Plus,
  RefreshCw,
  Clock,
  Briefcase,
  PieChart,
  ArrowUpRight,
  ArrowDownRight,
  ShieldCheck,
  Eye,
} from 'lucide-react';
import { StockDetailResponse, BrokerTradeItem } from '../types/stock';
import { fetchStockDetail } from '../services/stockApi';

interface StockDetailModalProps {
  symbol: string;
  isOpen: boolean;
  onClose: () => void;
  isInPortfolio?: boolean;
  onTogglePortfolio?: (stock: { symbol: string; name: string; price: number; stopLossPrice: number }) => void;
  isInWatchRadar?: boolean;
  onToggleWatchRadar?: (payload: {
    symbol: string;
    name: string;
    price: number;
    ma20?: number;
    stopLossPrice?: number;
    targetPrice?: number;
    strategyType: 'momentum' | 'turnaround';
    note: string;
    officialDisposition?: StockDetailResponse['officialDisposition'];
    source: 'detail';
  }) => Promise<{ blockedMessage?: string } | void> | void;
}

export function StockDetailModal({
  symbol,
  isOpen,
  onClose,
  isInPortfolio = false,
  onTogglePortfolio,
  isInWatchRadar = false,
  onToggleWatchRadar,
}: StockDetailModalProps) {
  const [data, setData] = useState<StockDetailResponse | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [watchRadarNotice, setWatchRadarNotice] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<'topVolume' | 'topBuy' | 'topSell' | 'institutional' | 'prices'>('topVolume');

  // Helper to translate institutional names to Chinese
  const getInstitutionalNameZh = (name: string): string => {
    if (/Foreign_Investor|外資/i.test(name)) return '外資';
    if (/Foreign_Dealer_Self|外資自營商/i.test(name)) return '外資自營商';
    if (/Investment_Trust|Trust|投信/i.test(name)) return '投信';
    if (/Dealer_self|自營商自行買賣/i.test(name)) return '自營商(自行買賣)';
    if (/Dealer_Hedging|自營商避險/i.test(name)) return '自營商(避險)';
    if (/Dealer|自營商/i.test(name)) return '自營商';
    return name || '法人';
  };

  // Group institutional chips by date and aggregate Foreign, Trust, Dealer
  const dailyChips = useMemo(() => {
    if (!data?.chips || !Array.isArray(data.chips) || data.chips.length === 0) return [];

    const mapByDate = new Map<
      string,
      {
        foreignBuy: number;
        foreignSell: number;
        trustBuy: number;
        trustSell: number;
        dealerBuy: number;
        dealerSell: number;
      }
    >();

    for (const c of data.chips) {
      if (!c.date) continue;
      if (!mapByDate.has(c.date)) {
        mapByDate.set(c.date, {
          foreignBuy: 0,
          foreignSell: 0,
          trustBuy: 0,
          trustSell: 0,
          dealerBuy: 0,
          dealerSell: 0,
        });
      }
      const entry = mapByDate.get(c.date)!;
      const name = String(c.name || '').trim();
      const buy = Number(c.buy) || 0;
      const sell = Number(c.sell) || 0;

      if (/Foreign/i.test(name) || /外資/i.test(name)) {
        entry.foreignBuy += buy;
        entry.foreignSell += sell;
      } else if (/Trust/i.test(name) || /投信/i.test(name)) {
        entry.trustBuy += buy;
        entry.trustSell += sell;
      } else if (/Dealer/i.test(name) || /自營/i.test(name)) {
        entry.dealerBuy += buy;
        entry.dealerSell += sell;
      } else {
        entry.foreignBuy += buy;
        entry.foreignSell += sell;
      }
    }

    // Sort dates descending (latest trading day first)
    const sortedDates = Array.from(mapByDate.keys()).sort((a, b) => b.localeCompare(a));
    const recent10Dates = sortedDates.slice(0, 10);

    return recent10Dates.map((date) => {
      const d = mapByDate.get(date)!;
      const foreignNet = Math.round((d.foreignBuy - d.foreignSell) / 1000);
      const trustNet = Math.round((d.trustBuy - d.trustSell) / 1000);
      const dealerNet = Math.round((d.dealerBuy - d.dealerSell) / 1000);
      const totalNet = foreignNet + trustNet + dealerNet;

      return {
        date,
        foreignNet,
        trustNet,
        dealerNet,
        totalNet,
      };
    });
  }, [data?.chips]);

  const chip10DaysTotals = useMemo(() => {
    return dailyChips.reduce(
      (acc, day) => {
        acc.foreignNet += day.foreignNet;
        acc.trustNet += day.trustNet;
        acc.dealerNet += day.dealerNet;
        acc.totalNet += day.totalNet;
        return acc;
      },
      { foreignNet: 0, trustNet: 0, dealerNet: 0, totalNet: 0 }
    );
  }, [dailyChips]);

  // Load detail whenever symbol changes or modal opens
  const loadDetail = async () => {
    if (!symbol) return;
    setIsLoading(true);
    setError(null);
    try {
      const res = await fetchStockDetail(symbol);
      if (res) {
        setData(res);
      } else {
        setError(`無法載入股票代碼 ${symbol} 的詳細資料，請稍後重試。`);
      }
    } catch (e: any) {
      setError(e?.message || '載入個股詳情失敗');
    } finally {
      setIsLoading(false);
    }
  };

  useEffect(() => {
    setWatchRadarNotice(null);
    if (isOpen && symbol) {
      loadDetail();
    }
  }, [isOpen, symbol]);

  // Handle ESC key to close
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && isOpen) {
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, onClose]);

  if (!isOpen) return null;

  const brokerSummary = data?.brokerTrading;
  const isUp = (data?.change ?? 0) >= 0;

  // v4.2.0 前 5 大成交量券商合計淨賣超防呆：嚴禁顯示「主力大戶積極佈局買超」
  const top5NetAmount =
    brokerSummary?.netTop5Amount !== undefined
      ? brokerSummary.netTop5Amount
      : brokerSummary?.topBrokersByVolume?.reduce((sum, b) => sum + (b.netAmount || 0), 0) ?? 0;
  const isTop5NetSellConflict =
    top5NetAmount < 0 && Boolean(brokerSummary?.sentimentLabel?.includes('積極佈局買超'));
  const effectiveSentimentLabel = isTop5NetSellConflict
    ? '⚠️ 籌碼分歧（短線大戶／外資調節）'
    : brokerSummary?.sentimentLabel;
  const effectiveSentiment = isTop5NetSellConflict ? 'NEUTRAL' : brokerSummary?.sentiment;

  const isHighDayTrading = Boolean(
    data?.isHighDayTrading ||
      (data?.dayTradingRatio !== null && data?.dayTradingRatio !== undefined && data.dayTradingRatio >= 55) ||
      (brokerSummary?.shortTermBrokersSelling && brokerSummary.shortTermBrokersSelling.length > 0)
  );
  const highDayTradingText =
    data?.dayTradingWarning ||
    (data?.dayTradingRatio !== null && data?.dayTradingRatio !== undefined
      ? `⚠️ 高當沖/隔日沖籌碼凌亂（當沖率 ${data.dayTradingRatio.toFixed(1)}%）`
      : '⚠️ 高當沖/隔日沖籌碼凌亂（短線券商大賣調節）');

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-5 bg-black/80 backdrop-blur-md overflow-y-auto animate-fadeIn">
      <div
        className="relative w-full max-w-4xl bg-slate-900 border border-slate-800 rounded-3xl shadow-2xl overflow-hidden flex flex-col max-h-[92vh] my-auto"
        onClick={(e) => e.stopPropagation()}
      >
        {/* ========================================================================= */}
        {/* Modal Header: Stock Symbol, Name, Price, Industry, Close Button         */}
        {/* ========================================================================= */}
        <div className="p-5 sm:p-6 bg-gradient-to-r from-slate-900 via-slate-850 to-slate-900 border-b border-slate-800 flex flex-wrap items-center justify-between gap-4 sticky top-0 z-20 backdrop-blur-md">
          <div className="flex flex-wrap items-center gap-3">
            <div className="w-12 h-12 rounded-2xl bg-gradient-to-br from-rose-500/20 to-indigo-500/20 border border-slate-700 flex items-center justify-center text-white font-mono font-black text-lg shadow-inner">
              {symbol}
            </div>
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="text-xl sm:text-2xl font-black text-white tracking-tight">
                  {data?.name || `股票 ${symbol}`}
                </h2>
                <span className="text-xs font-mono px-2 py-0.5 rounded bg-slate-800 text-slate-300 font-bold">
                  {symbol}
                </span>

                {data?.industryTheme && (
                  <span
                    className={`text-xs px-2.5 py-0.5 rounded-full font-semibold flex items-center gap-1 border ${
                      data.isPriorityWhiteList
                        ? 'bg-rose-500/15 border-rose-500/40 text-rose-300 shadow-sm'
                        : 'bg-indigo-500/15 border-indigo-500/30 text-indigo-300'
                    }`}
                  >
                    <Sparkles className="w-3 h-3 text-amber-400" />
                    <span>{data.industryTheme}</span>
                  </span>
                )}

                {isHighDayTrading && (
                  <span className="text-xs px-2.5 py-0.5 rounded-full font-bold bg-orange-500/20 border border-orange-500/50 text-orange-300 shadow-sm">
                    {highDayTradingText}
                  </span>
                )}

                {data?.officialDisposition && (
                  <span
                    className="text-xs px-2.5 py-0.5 rounded-full font-bold bg-rose-600/25 border border-rose-500/60 text-rose-300 shadow-sm"
                    title={data.officialDisposition.reason || '官方處置期間（分盤交易、流動性受限）'}
                  >
                    🚨 處置股警戒（{data.officialDisposition.period}）
                  </span>
                )}
              </div>

              {data && (
                <div className="flex flex-wrap items-center gap-3 text-xs text-slate-400 mt-1">
                  <span>
                    成交量 <strong className="text-slate-200">{data.volume?.toLocaleString()}</strong> 張
                  </span>
                  <span>•</span>
                  <span>
                    昨收 <strong className="text-slate-300">${data.prevClose?.toFixed(2)}</strong>
                  </span>
                  <span>•</span>
                  <span className="flex items-center gap-1">
                    <Clock className="w-3 h-3 text-slate-500" />
                    撮合 {data.updateTime || '即時'}
                  </span>
                </div>
              )}
            </div>
          </div>

          {/* Right Action Controls: Price + Watch Radar + Toggle Portfolio + Close */}
          <div className="flex flex-wrap items-center justify-end gap-2 sm:gap-3 self-end sm:self-center">
            {data && (
              <div className="text-right">
                <div className="text-2xl sm:text-3xl font-black text-white font-mono">
                  ${data.price?.toFixed(2)}
                </div>
                <div
                  className={`text-xs sm:text-sm font-bold flex items-center justify-end gap-1 font-mono ${
                    isUp ? 'text-rose-400' : 'text-emerald-400'
                  }`}
                >
                  {isUp ? <ArrowUpRight className="w-4 h-4" /> : <ArrowDownRight className="w-4 h-4" />}
                  <span>
                    {isUp ? '+' : ''}
                    {data.change?.toFixed(2)} ({isUp ? '+' : ''}
                    {data.changePercent?.toFixed(2)}%)
                  </span>
                </div>
              </div>
            )}

            {onToggleWatchRadar && data && (
              <button
                type="button"
                onClick={async () => {
                  setWatchRadarNotice(null);
                  const ma20Val = data.ma20 && data.ma20 > 0 ? data.ma20 : 0;
                  const computedStop =
                    data.stopLossPrice && data.stopLossPrice > 0
                      ? data.stopLossPrice
                      : ma20Val > 0
                      ? Math.min(ma20Val * 0.97, data.price * 0.95)
                      : data.price * 0.95;
                  const result = await onToggleWatchRadar({
                    symbol: data.symbol,
                    name: data.name,
                    price: data.price,
                    ma20: data.ma20,
                    stopLossPrice: Number(computedStop.toFixed(1)),
                    targetPrice: Number((data.price * 1.15).toFixed(1)),
                    strategyType: 'momentum',
                    note: '主力籌碼詳情加入觀察',
                    officialDisposition: data.officialDisposition,
                    source: 'detail',
                  });
                  if (result && result.blockedMessage) {
                    setWatchRadarNotice(result.blockedMessage);
                  }
                }}
                className={`px-3 py-2 rounded-xl text-xs font-bold flex items-center gap-1.5 transition cursor-pointer border whitespace-nowrap ${
                  isInWatchRadar
                    ? 'bg-cyan-500/20 text-cyan-300 border-cyan-500/50 hover:bg-cyan-500/30 shadow-sm shadow-cyan-950/30'
                    : 'bg-slate-800/80 hover:bg-cyan-950/60 text-cyan-300 border-cyan-500/40'
                }`}
                title={isInWatchRadar ? '已在積極觀察清單中，點擊可移出' : '加入積極觀察清單，盤中每 5 分鐘追蹤進場訊號'}
              >
                <Eye className="w-4 h-4" />
                <span>{isInWatchRadar ? '觀察中' : '積極觀察'}</span>
              </button>
            )}

            {onTogglePortfolio && data && (
              <button
                onClick={() =>
                  onTogglePortfolio({
                    symbol: data.symbol,
                    name: data.name,
                    price: data.price,
                    stopLossPrice: data.stopLossPrice || data.ma20 || data.price * 0.95,
                  })
                }
                className={`px-3 py-2 rounded-xl text-xs font-bold flex items-center gap-1.5 transition cursor-pointer whitespace-nowrap ${
                  isInPortfolio
                    ? 'bg-slate-800 text-rose-400 border border-rose-500/40 hover:bg-slate-750'
                    : 'bg-rose-600 hover:bg-rose-500 text-white shadow-lg shadow-rose-900/30'
                }`}
                title={isInPortfolio ? '已在自選追蹤清單中，點擊可移除' : '加入自選持股監控'}
              >
                {isInPortfolio ? (
                  <>
                    <Check className="w-4 h-4" />
                    <span>已在自選</span>
                  </>
                ) : (
                  <>
                    <Plus className="w-4 h-4" />
                    <span>加入自選</span>
                  </>
                )}
              </button>
            )}

            <button
              onClick={onClose}
              className="p-2 rounded-xl bg-slate-800/80 hover:bg-slate-700 text-slate-400 hover:text-white transition flex-shrink-0 cursor-pointer"
              title="關閉 (ESC)"
            >
              <X className="w-5 h-5" />
            </button>
          </div>
        </div>

        {/* ========================================================================= */}
        {/* Modal Body                                                               */}
        {/* ========================================================================= */}
        <div className="p-5 sm:p-6 overflow-y-auto space-y-6 flex-1">
          {watchRadarNotice && (
            <div className="p-3 rounded-2xl bg-rose-950/60 border border-rose-500/50 text-xs text-rose-200 flex items-center justify-between gap-2">
              <span className="font-semibold">{watchRadarNotice}</span>
              <button
                type="button"
                onClick={() => setWatchRadarNotice(null)}
                className="text-rose-300 hover:text-white p-1 cursor-pointer flex-shrink-0"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          )}
          {isLoading ? (
            <div className="py-20 text-center space-y-3">
              <RefreshCw className="w-8 h-8 text-rose-500 animate-spin mx-auto" />
              <p className="text-sm font-medium text-slate-300">正在調閱證交所與主力分點券商籌碼大數據...</p>
              <p className="text-xs text-slate-500">同步計算近 5 日主力成交分點買賣超與 20MA 防守點</p>
            </div>
          ) : error ? (
            <div className="py-12 text-center rounded-2xl bg-rose-950/20 border border-rose-800/60 p-6 space-y-3">
              <AlertTriangle className="w-8 h-8 text-rose-400 mx-auto" />
              <h3 className="text-sm font-bold text-rose-300">{error}</h3>
              <button
                onClick={loadDetail}
                className="px-4 py-2 rounded-xl bg-rose-600 text-white text-xs font-bold hover:bg-rose-500 transition"
              >
                重新載入
              </button>
            </div>
          ) : data ? (
            <>
              {/* --------------------------------------------------------------------- */}
              {/* 1. 技術面與風控指標橫幅 (MA5, MA10, MA20, 乖離率, 停損防守, ATR%)       */}
              {/* --------------------------------------------------------------------- */}
              {data.hasCorporateActionAdjusted && (
                <div className="flex items-center justify-end -mb-1.5">
                  <span
                    className="inline-flex items-center gap-1.5 text-[11px] font-semibold px-2.5 py-0.5 rounded-lg bg-slate-800/90 border border-sky-500/40 text-sky-300"
                    title="偵測到除權息或面額分割異常跳空，均線與 ATR% 已自動前復權還原"
                  >
                    已還原除權息／分割跳空
                  </span>
                </div>
              )}
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs">
                <div className="p-3.5 rounded-2xl bg-slate-950/80 border border-slate-800">
                  <span className="text-[11px] text-slate-500 block mb-0.5">5MA / 10MA / 20MA</span>
                  <div className="font-mono font-bold text-slate-200">
                    ${data.ma5?.toFixed(1)} / ${data.ma10?.toFixed(1)} /{' '}
                    <span className="text-amber-300">${data.ma20?.toFixed(1)}</span>
                  </div>
                  <div className="text-[10px] text-slate-400 mt-1">
                    {data.ma5 && data.ma10 && data.ma20 && data.ma5 > data.ma10 && data.ma10 > data.ma20 ? (
                      data.price >= data.ma5 ? (
                        <span className="text-rose-400 font-bold">多頭發散排列 (價&gt;5&gt;10&gt;20)</span>
                      ) : data.price < data.ma20 ? (
                        <span className="text-amber-400 font-bold">均線多頭但跌破月線 (轉弱警示)</span>
                      ) : (
                        <span className="text-amber-300">多頭回測整理 (跌破5MA)</span>
                      )
                    ) : (
                      <span className="text-slate-400">均線震盪整理</span>
                    )}
                  </div>
                </div>

                <div className="p-3.5 rounded-2xl bg-slate-950/80 border border-slate-800">
                  <span className="text-[11px] text-slate-500 block mb-0.5">20MA 月線乖離率</span>
                  <div
                    className={`font-mono font-black text-base ${
                      (data.bias20ma ?? 0) >= 0 ? 'text-rose-400' : 'text-emerald-400'
                    }`}
                  >
                    {(data.bias20ma ?? 0) >= 0 ? '+' : ''}
                    {data.bias20ma?.toFixed(2)}%
                  </div>
                  <div className="text-[10px] text-slate-400 mt-1">
                    {Math.abs(data.bias20ma ?? 0) > 10 ? '⚠️ 留意正乖離過大短線拉回' : '乖離健康安全區'}
                  </div>
                </div>

                <div className="p-3.5 rounded-2xl bg-slate-950/80 border border-rose-900/40">
                  <span className="text-[11px] text-rose-400 font-bold block mb-0.5 flex items-center gap-1">
                    <ShieldAlert className="w-3 h-3 text-rose-500" />
                    波段停損防守錨定價
                  </span>
                  <div className="font-mono font-black text-base text-rose-300">
                    ${data.stopLossPrice?.toFixed(2) || data.ma20?.toFixed(2)}
                  </div>
                  <div className="text-[10px] text-slate-400 mt-1">
                    距防守點位{' '}
                    <span className="font-bold text-slate-200">
                      {data.price && (data.stopLossPrice || data.ma20)
                        ? `${(
                            ((data.price - (data.stopLossPrice || data.ma20!)) / data.price) *
                            100
                          ).toFixed(1)}%`
                        : '0%'}
                    </span>
                  </div>
                </div>

                <div className="p-3.5 rounded-2xl bg-slate-950/80 border border-slate-800">
                  <span className="text-[11px] text-slate-500 block mb-0.5">近 20 日 ATR% 波動度</span>
                  <div className="font-mono font-bold text-white text-base">
                    {data.atrPct?.toFixed(2)}%
                    <span className="text-xs text-slate-400 font-normal ml-1">
                      (${data.atr20?.toFixed(2)})
                    </span>
                  </div>
                  <div className="text-[10px] text-slate-400 mt-1">
                    {(data.atrPct ?? 0) >= 1.8 ? (
                      <span className="text-emerald-400 font-medium">具備波段活性 (&ge;1.8%)</span>
                    ) : (
                      <span className="text-slate-500">波動平緩</span>
                    )}
                  </div>
                </div>
              </div>

              {/* 1.5 v5.5.0 市場結構與週線強弱資訊條 */}
              {data.marketStructure && (
                <div className="px-3.5 py-2.5 rounded-2xl bg-slate-950/85 border border-slate-800 flex flex-wrap items-center justify-between gap-2 text-xs">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-[11px] text-slate-500 font-semibold">市場結構與週線強弱</span>
                    <span
                      className={`px-2 py-0.5 rounded-lg border font-bold text-[11px] ${
                        data.marketStructure.state === 'UPTREND'
                          ? 'bg-emerald-500/15 border-emerald-500/40 text-emerald-300'
                          : data.marketStructure.state === 'REVERSAL'
                          ? 'bg-amber-500/15 border-amber-500/40 text-amber-300'
                          : data.marketStructure.state === 'BREAKDOWN' || data.marketStructure.state === 'DOWNTREND'
                          ? 'bg-rose-500/15 border-rose-500/45 text-rose-300'
                          : 'bg-slate-800/80 border-slate-700 text-slate-300'
                      }`}
                    >
                      {data.marketStructure.stateLabel}
                    </span>
                    {data.marketStructure.weeklyStatus && (
                      <span
                        className={`px-2 py-0.5 rounded-lg border font-semibold text-[11px] ${
                          data.marketStructure.weeklyStatus === 'BROKEN_OUT'
                            ? 'bg-rose-500/15 border-rose-500/40 text-rose-300'
                            : data.marketStructure.weeklyStatus === 'NEAR_HIGH'
                            ? 'bg-cyan-500/15 border-cyan-500/40 text-cyan-300'
                            : data.marketStructure.weeklyStatus === 'FAR_BELOW'
                            ? 'bg-slate-800/80 border-rose-500/30 text-rose-300/90'
                            : 'bg-slate-800/80 border-slate-700 text-slate-300'
                        }`}
                      >
                        {data.marketStructure.weeklyShortTag || data.marketStructure.weeklyLabel}
                      </span>
                    )}
                  </div>

                  <div className="flex flex-wrap items-center gap-x-4 gap-y-1 font-mono text-[11px] text-slate-300">
                    <span>
                      結構防守價 L2:{' '}
                      <strong className="text-amber-300">
                        {data.marketStructure.structureSupport !== null
                          ? `$${data.marketStructure.structureSupport.toFixed(2)}`
                          : '—'}
                      </strong>
                    </span>
                    <span>
                      上週高點:{' '}
                      <strong className="text-white">
                        {data.marketStructure.prevWeekHigh !== null
                          ? `$${data.marketStructure.prevWeekHigh.toFixed(2)}`
                          : '—'}
                      </strong>
                      {data.marketStructure.distToPrevWeekHighPct !== null && (
                        <span
                          className={`ml-1 font-bold ${
                            data.marketStructure.distToPrevWeekHighPct >= 0
                              ? 'text-rose-400'
                              : data.marketStructure.distToPrevWeekHighPct >= -3.5
                              ? 'text-cyan-300'
                              : data.marketStructure.distToPrevWeekHighPct < -8
                              ? 'text-emerald-400'
                              : 'text-slate-400'
                          }`}
                        >
                          (距 {data.marketStructure.distToPrevWeekHighPct >= 0 ? '+' : ''}
                          {data.marketStructure.distToPrevWeekHighPct.toFixed(2)}%)
                        </span>
                      )}
                    </span>
                  </div>
                </div>
              )}

              {/* --------------------------------------------------------------------- */}
              {/* 2. 🌟 核心重點：【主力分點籌碼統計 (最近 5 日)】                       */}
              {/* --------------------------------------------------------------------- */}
              <section className="rounded-3xl bg-gradient-to-br from-slate-950 via-slate-900 to-slate-950 border border-slate-800 p-5 sm:p-6 shadow-xl relative overflow-hidden">
                <div className="absolute top-0 right-0 w-96 h-96 bg-indigo-600/10 rounded-full blur-3xl pointer-events-none" />

                {/* Section Header */}
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-4 border-b border-slate-800">
                  <div className="flex items-center gap-3">
                    <div className="w-10 h-10 rounded-2xl bg-gradient-to-br from-rose-500/20 via-indigo-500/20 to-purple-500/20 border border-indigo-500/40 flex items-center justify-center text-indigo-400 shadow-md">
                      <Building2 className="w-5 h-5 text-indigo-300" />
                    </div>
                    <div>
                      <div className="flex items-center gap-2">
                        <h3 className="text-base sm:text-lg font-black text-white tracking-tight flex items-center gap-2">
                          <span>主力分點籌碼統計</span>
                          <span className="text-xs px-2.5 py-0.5 rounded-full bg-indigo-500/20 border border-indigo-500/40 text-indigo-300 font-bold">
                            最近 5 日
                          </span>
                        </h3>
                      </div>
                      <p className="text-xs text-slate-400 mt-0.5">
                        全市場權威統計：深度追蹤 5 日成交量最大前 5 家券商買賣超金額，判斷主力介入真實動向
                      </p>
                    </div>
                  </div>

                  {effectiveSentimentLabel && (
                    <div
                      className={`px-3 py-1.5 rounded-xl border text-xs font-bold self-start sm:self-auto flex items-center gap-1.5 shadow-sm ${
                        effectiveSentiment === 'BULLISH'
                          ? 'bg-rose-500/20 border-rose-500/50 text-rose-300'
                          : effectiveSentiment === 'BEARISH'
                          ? 'bg-emerald-500/20 border-emerald-500/50 text-emerald-300'
                          : effectiveSentimentLabel.includes('籌碼分歧')
                          ? 'bg-amber-500/20 border-amber-500/50 text-amber-300'
                          : 'bg-slate-800 border-slate-700 text-slate-300'
                      }`}
                    >
                      <span>{effectiveSentimentLabel}</span>
                    </div>
                  )}
                </div>

                {isHighDayTrading && (
                  <div className="mt-4 p-3.5 rounded-2xl bg-gradient-to-r from-orange-950/60 to-rose-950/50 border border-orange-500/50 text-xs text-orange-200 flex items-start gap-2.5 shadow-sm">
                    <AlertTriangle className="w-4 h-4 text-orange-400 flex-shrink-0 mt-0.5" />
                    <div className="space-y-0.5">
                      <span className="font-black text-orange-300">{highDayTradingText}</span>
                      <p className="text-[11px] text-orange-200/90 leading-relaxed">
                        短線當沖／隔日沖資金占比偏高，盤中震盪洗盤與尾盤倒貨風險顯著上升，切勿盤中追價，建議嚴控倉位並以收盤站穩關鍵支撐再行評估。
                      </p>
                    </div>
                  </div>
                )}

                {brokerSummary ? (
                  <div className="mt-4 space-y-4">
                    {/* Top 4 Summary Cards */}
                    <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs">
                      <div className="p-3.5 rounded-2xl bg-slate-900/90 border border-slate-800">
                        <span className="text-[11px] text-slate-500 block mb-0.5">主力 5 日淨買賣超金額</span>
                        <div
                          className={`text-lg sm:text-xl font-black font-mono ${
                            brokerSummary.majorNetLots >= 0 ? 'text-rose-400' : 'text-emerald-400'
                          }`}
                        >
                          {brokerSummary.majorNetAmountFormatted ||
                            `${brokerSummary.majorNetLots >= 0 ? '+' : ''}${brokerSummary.majorNetLots} 張`}
                        </div>
                        <div className="text-[10px] text-slate-400 mt-1">
                          淨買賣超張數：
                          <span className="font-bold text-white">
                            {brokerSummary.majorNetLots >= 0 ? '+' : ''}
                            {brokerSummary.majorNetLots?.toLocaleString()} 張
                          </span>
                        </div>
                      </div>

                      <div className="p-3.5 rounded-2xl bg-slate-900/90 border border-slate-800">
                        <span className="text-[11px] text-slate-500 block mb-0.5">買賣超佔成交量比重</span>
                        <div className="text-lg sm:text-xl font-black font-mono text-indigo-300">
                          {brokerSummary.volumeRate}%
                        </div>
                        <div className="text-[10px] text-slate-400 mt-1">
                          {brokerSummary.volumeRate >= 20 ? (
                            <span className="text-amber-400 font-bold">主力控盤力道極強 (&ge;20%)</span>
                          ) : (
                            <span className="text-slate-400">主力籌碼均勻分散</span>
                          )}
                        </div>
                      </div>

                      <div className="p-3.5 rounded-2xl bg-slate-900/90 border border-slate-800">
                        <span className="text-[11px] text-slate-500 block mb-0.5">主力累計買超張數</span>
                        <div className="text-lg sm:text-xl font-black font-mono text-rose-400">
                          +{brokerSummary.majorBuyLots?.toLocaleString()} 張
                        </div>
                        <div className="text-[10px] text-slate-400 mt-1">
                          買方主力資金集中
                        </div>
                      </div>

                      <div className="p-3.5 rounded-2xl bg-slate-900/90 border border-slate-800">
                        <span className="text-[11px] text-slate-500 block mb-0.5">主力累計賣超張數</span>
                        <div className="text-lg sm:text-xl font-black font-mono text-emerald-400">
                          {brokerSummary.majorSellLots?.toLocaleString()} 張
                        </div>
                        <div className="text-[10px] text-slate-400 mt-1">
                          賣方調節籌碼流出
                        </div>
                      </div>
                    </div>

                    {/* Qualitative Analysis Box */}
                    {brokerSummary.analysis && (
                      <div className="p-3.5 rounded-2xl bg-slate-900/80 border border-indigo-900/40 text-xs text-slate-300 flex items-start gap-2.5">
                        <Activity className="w-4 h-4 text-indigo-400 flex-shrink-0 mt-0.5" />
                        <div className="space-y-0.5">
                          <span className="font-bold text-indigo-200">主力動態綜效評估：</span>
                          <span className="text-slate-300 leading-relaxed">
                            {brokerSummary.analysis
                              .replace(/淨賣超\s*\+/g, '淨賣超 -')
                              .replace(/淨買超\s*-/g, '淨買超 +')}
                          </span>
                        </div>
                      </div>
                    )}

                    {/* Sub-tabs for Broker Analysis */}
                    <div className="pt-2">
                      <div className="flex flex-wrap items-center gap-2 border-b border-slate-800 pb-3">
                        <button
                          onClick={() => setActiveTab('topVolume')}
                          className={`px-3 py-1.5 rounded-xl text-xs font-bold transition flex items-center gap-1.5 ${
                            activeTab === 'topVolume'
                              ? 'bg-indigo-600 text-white shadow-md shadow-indigo-900/40'
                              : 'bg-slate-850 text-slate-400 hover:text-white'
                          }`}
                        >
                          <BarChart3 className="w-3.5 h-3.5" />
                          <span>成交量最大前 5 家券商 (核心)</span>
                        </button>

                        <button
                          onClick={() => setActiveTab('topBuy')}
                          className={`px-3 py-1.5 rounded-xl text-xs font-bold transition flex items-center gap-1.5 ${
                            activeTab === 'topBuy'
                              ? 'bg-rose-600 text-white shadow-md shadow-rose-900/40'
                              : 'bg-slate-850 text-slate-400 hover:text-white'
                          }`}
                        >
                          <TrendingUp className="w-3.5 h-3.5" />
                          <span>買超前 5 名主力</span>
                        </button>

                        <button
                          onClick={() => setActiveTab('topSell')}
                          className={`px-3 py-1.5 rounded-xl text-xs font-bold transition flex items-center gap-1.5 ${
                            activeTab === 'topSell'
                              ? 'bg-emerald-600 text-white shadow-md shadow-emerald-900/40'
                              : 'bg-slate-850 text-slate-400 hover:text-white'
                          }`}
                        >
                          <TrendingDown className="w-3.5 h-3.5" />
                          <span>賣超前 5 名主力</span>
                        </button>
                      </div>

                      {/* Tab 1: 成交量最大前 5 家券商買賣超金額 (核心規格) */}
                      {/* Tab 1: 成交量最大前 5 家券商買賣超金額 (核心規格) */}
                      {activeTab === 'topVolume' && (
                        <div className="mt-3 space-y-3">
                          {/* Mobile Card Layout (md:hidden): Completely fixes mobile text wrapping and overlapping */}
                          <div className="space-y-2.5 md:hidden">
                            {brokerSummary.topBrokersByVolume?.map((broker, idx) => {
                              const isBuy = broker.netLots > 0;
                              const isSell = broker.netLots < 0;

                              return (
                                <div
                                  key={idx}
                                  className="p-3 rounded-2xl bg-slate-900 border border-slate-800 space-y-2.5"
                                >
                                  <div className="flex items-center justify-between gap-2 border-b border-slate-800/80 pb-2">
                                    <div className="flex items-center gap-2 min-w-0">
                                      <span className="w-5 h-5 rounded-full bg-slate-800 text-[10px] font-mono font-bold flex items-center justify-center text-slate-300 flex-shrink-0">
                                        #{idx + 1}
                                      </span>
                                      <span className="font-bold text-white text-sm truncate">
                                        {broker.name}
                                      </span>
                                      <span className="text-[10px] font-mono text-indigo-300 bg-indigo-950/70 border border-indigo-900/60 px-1.5 py-0.5 rounded flex-shrink-0 whitespace-nowrap">
                                        佔 {broker.volumeRatioPct ?? 0}%
                                      </span>
                                    </div>
                                    <span
                                      className={`text-[10px] px-2 py-0.5 rounded-full font-bold flex-shrink-0 whitespace-nowrap ${
                                        isBuy
                                          ? 'bg-rose-500/20 text-rose-300 border border-rose-500/40'
                                          : isSell
                                          ? 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/40'
                                          : 'bg-slate-800 text-slate-400'
                                      }`}
                                    >
                                      {isBuy ? '主力買超' : isSell ? '主力調節' : '多空換手'}
                                    </span>
                                  </div>

                                  <div className="grid grid-cols-3 gap-1.5 text-center">
                                    <div className="p-2 rounded-xl bg-slate-950/70 border border-slate-850">
                                      <div className="text-[10px] text-slate-500 whitespace-nowrap">買進 / 賣出</div>
                                      <div className="text-[11px] font-mono font-medium mt-0.5 whitespace-nowrap">
                                        <span className="text-rose-400">+{broker.buyLots?.toLocaleString()}</span>
                                        <span className="text-slate-600 mx-0.5">/</span>
                                        <span className="text-emerald-400">-{broker.sellLots?.toLocaleString()}</span>
                                      </div>
                                    </div>
                                    <div className="p-2 rounded-xl bg-slate-950/70 border border-slate-850">
                                      <div className="text-[10px] text-slate-500 whitespace-nowrap">淨買賣超</div>
                                      <div
                                        className={`text-xs font-mono font-bold mt-0.5 whitespace-nowrap ${
                                          isBuy ? 'text-rose-400' : isSell ? 'text-emerald-400' : 'text-slate-400'
                                        }`}
                                      >
                                        {isBuy ? '+' : ''}
                                        {broker.netLots?.toLocaleString()} 張
                                      </div>
                                    </div>
                                    <div className="p-2 rounded-xl bg-slate-950/70 border border-slate-850">
                                      <div className="text-[10px] text-slate-500 whitespace-nowrap">金額</div>
                                      <div
                                        className={`text-xs font-mono font-black mt-0.5 whitespace-nowrap ${
                                          isBuy ? 'text-rose-300' : isSell ? 'text-emerald-300' : 'text-slate-300'
                                        }`}
                                      >
                                        {broker.netAmountFormatted}
                                      </div>
                                    </div>
                                  </div>
                                </div>
                              );
                            })}
                          </div>

                          {/* Desktop Table View (hidden md:block) */}
                          <div className="hidden md:block overflow-x-auto">
                            <table className="w-full min-w-[720px] text-left text-xs text-slate-300 whitespace-nowrap">
                              <thead>
                                <tr className="border-b border-slate-800 text-[11px] text-slate-500 font-semibold">
                                  <th className="pb-2 pl-2 whitespace-nowrap">排名 / 主力分點券商</th>
                                  <th className="pb-2 text-right whitespace-nowrap">成交量佔比</th>
                                  <th className="pb-2 text-right whitespace-nowrap">5日總成交量</th>
                                  <th className="pb-2 text-right whitespace-nowrap">買進張數 / 賣出張數</th>
                                  <th className="pb-2 text-right font-bold text-slate-400 whitespace-nowrap">買賣超張數</th>
                                  <th className="pb-2 text-right font-bold text-white pr-2 whitespace-nowrap">買賣超金額</th>
                                  <th className="pb-2 text-center whitespace-nowrap">籌碼動態</th>
                                </tr>
                              </thead>
                              <tbody className="divide-y divide-slate-800/60">
                                {brokerSummary.topBrokersByVolume?.map((broker, idx) => {
                                  const isBuy = broker.netLots > 0;
                                  const isSell = broker.netLots < 0;

                                  return (
                                    <tr
                                      key={idx}
                                      className="hover:bg-slate-850/60 transition group"
                                    >
                                      {/* Broker Name & Rank */}
                                      <td className="py-2.5 pl-2 font-medium whitespace-nowrap">
                                        <div className="flex items-center gap-2 whitespace-nowrap">
                                          <span className="w-5 h-5 rounded-full bg-slate-800 text-[10px] font-mono font-bold flex items-center justify-center text-slate-400 group-hover:bg-indigo-600 group-hover:text-white transition flex-shrink-0">
                                            #{idx + 1}
                                          </span>
                                          <span className="font-bold text-white text-sm whitespace-nowrap">
                                            {broker.name}
                                          </span>
                                        </div>
                                      </td>

                                      {/* Volume Ratio with mini bar */}
                                      <td className="py-2.5 text-right font-mono whitespace-nowrap">
                                        <div className="flex items-center justify-end gap-1.5 whitespace-nowrap">
                                          <span className="text-slate-300 font-bold whitespace-nowrap">
                                            {broker.volumeRatioPct ?? 0}%
                                          </span>
                                          <div className="w-12 h-1.5 bg-slate-800 rounded-full overflow-hidden hidden sm:block flex-shrink-0">
                                            <div
                                              className="h-full bg-indigo-500 rounded-full"
                                              style={{ width: `${Math.min(100, (broker.volumeRatioPct ?? 0) * 4)}%` }}
                                            />
                                          </div>
                                        </div>
                                      </td>

                                      {/* Total Lots */}
                                      <td className="py-2.5 text-right font-mono text-slate-300 whitespace-nowrap">
                                        <span className="whitespace-nowrap">{broker.totalLots?.toLocaleString()} 張</span>
                                      </td>

                                      {/* Buy / Sell Lots */}
                                      <td className="py-2.5 text-right font-mono text-[11px] text-slate-400 whitespace-nowrap">
                                        <span className="text-rose-400 whitespace-nowrap">+{broker.buyLots?.toLocaleString()}</span>
                                        <span className="text-slate-600 mx-1">/</span>
                                        <span className="text-emerald-400 whitespace-nowrap">-{broker.sellLots?.toLocaleString()}</span>
                                      </td>

                                      {/* Net Lots */}
                                      <td
                                        className={`py-2.5 text-right font-mono font-bold whitespace-nowrap ${
                                          isBuy ? 'text-rose-400' : isSell ? 'text-emerald-400' : 'text-slate-400'
                                        }`}
                                      >
                                        <span className="whitespace-nowrap">
                                          {isBuy ? '+' : ''}
                                          {broker.netLots?.toLocaleString()} 張
                                        </span>
                                      </td>

                                      {/* Net Amount */}
                                      <td className="py-2.5 text-right font-mono font-black pr-2 whitespace-nowrap">
                                        <span
                                          className={`inline-block px-2 py-0.5 rounded-lg text-xs whitespace-nowrap ${
                                            isBuy
                                              ? 'bg-rose-500/20 text-rose-300 border border-rose-500/40'
                                              : isSell
                                              ? 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/40'
                                              : 'bg-slate-800 text-slate-400'
                                          }`}
                                        >
                                          {broker.netAmountFormatted}
                                        </span>
                                      </td>

                                      {/* Action Badge */}
                                      <td className="py-2.5 text-center whitespace-nowrap">
                                        {isBuy ? (
                                          <span className="inline-block text-[10px] px-2 py-0.5 rounded-full bg-rose-500/20 text-rose-300 font-bold border border-rose-500/40 whitespace-nowrap">
                                            主力買超
                                          </span>
                                        ) : isSell ? (
                                          <span className="inline-block text-[10px] px-2 py-0.5 rounded-full bg-emerald-500/20 text-emerald-300 font-bold border border-emerald-500/40 whitespace-nowrap">
                                            主力調節
                                          </span>
                                        ) : (
                                          <span className="inline-block text-[10px] px-2 py-0.5 rounded-full bg-slate-800 text-slate-400 whitespace-nowrap">
                                            多空換手
                                          </span>
                                        )}
                                      </td>
                                    </tr>
                                  );
                                })}
                              </tbody>
                            </table>
                          </div>
                        </div>
                      )}

                      {/* Tab 2: 買超前 5 名主力券商 */}
                      {activeTab === 'topBuy' && (
                        <div className="mt-3 space-y-3">
                          {/* Mobile Card Layout (md:hidden) */}
                          <div className="space-y-2.5 md:hidden">
                            {brokerSummary.topBuyBrokers?.map((broker, idx) => (
                              <div
                                key={idx}
                                className="p-3 rounded-2xl bg-slate-900 border border-slate-800 space-y-2.5"
                              >
                                <div className="flex items-center justify-between gap-2 border-b border-slate-800/80 pb-2">
                                  <div className="flex items-center gap-2 min-w-0">
                                    <span className="w-5 h-5 rounded-full bg-rose-500/20 text-rose-400 text-[10px] font-mono font-bold flex items-center justify-center flex-shrink-0">
                                      +{idx + 1}
                                    </span>
                                    <span className="font-bold text-white text-sm truncate">{broker.name}</span>
                                  </div>
                                  <span className="text-xs font-black font-mono px-2 py-0.5 rounded-lg bg-rose-500/20 text-rose-300 border border-rose-500/40 whitespace-nowrap flex-shrink-0">
                                    {broker.netAmountFormatted}
                                  </span>
                                </div>
                                <div className="grid grid-cols-3 gap-1.5 text-center text-xs font-mono">
                                  <div className="p-2 rounded-xl bg-slate-950/70 border border-slate-850">
                                    <div className="text-[10px] text-slate-500 font-sans whitespace-nowrap">買進</div>
                                    <div className="text-rose-400 font-bold mt-0.5 whitespace-nowrap">+{broker.buyLots?.toLocaleString()}</div>
                                  </div>
                                  <div className="p-2 rounded-xl bg-slate-950/70 border border-slate-850">
                                    <div className="text-[10px] text-slate-500 font-sans whitespace-nowrap">賣出</div>
                                    <div className="text-slate-400 font-medium mt-0.5 whitespace-nowrap">-{broker.sellLots?.toLocaleString()}</div>
                                  </div>
                                  <div className="p-2 rounded-xl bg-slate-950/70 border border-slate-850">
                                    <div className="text-[10px] text-slate-500 font-sans whitespace-nowrap">淨買超</div>
                                    <div className="text-rose-400 font-black mt-0.5 whitespace-nowrap">+{broker.netLots?.toLocaleString()} 張</div>
                                  </div>
                                </div>
                              </div>
                            ))}
                          </div>

                          {/* Desktop Table (hidden md:block) */}
                          <div className="hidden md:block overflow-x-auto">
                            <table className="w-full min-w-[720px] text-left text-xs text-slate-300 whitespace-nowrap">
                              <thead>
                                <tr className="border-b border-slate-800 text-[11px] text-slate-500 font-semibold">
                                  <th className="pb-2 pl-2 whitespace-nowrap">主力買超券商分點</th>
                                  <th className="pb-2 text-right whitespace-nowrap">買進張數</th>
                                  <th className="pb-2 text-right whitespace-nowrap">賣出張數</th>
                                  <th className="pb-2 text-right font-bold text-rose-400 whitespace-nowrap">淨買超張數</th>
                                  <th className="pb-2 text-right font-bold text-rose-300 pr-2 whitespace-nowrap">淨買超金額</th>
                                  <th className="pb-2 text-right whitespace-nowrap">總成交金額</th>
                                </tr>
                              </thead>
                              <tbody className="divide-y divide-slate-800/60">
                                {brokerSummary.topBuyBrokers?.map((broker, idx) => (
                                  <tr key={idx} className="hover:bg-slate-850/60 transition">
                                    <td className="py-2.5 pl-2 font-bold text-white flex items-center gap-2 whitespace-nowrap">
                                      <span className="w-5 h-5 rounded-full bg-rose-500/20 text-rose-400 text-[10px] font-mono font-bold flex items-center justify-center flex-shrink-0">
                                        +{idx + 1}
                                      </span>
                                      <span className="whitespace-nowrap">{broker.name}</span>
                                    </td>
                                    <td className="py-2.5 text-right font-mono text-rose-400 whitespace-nowrap">
                                      +{broker.buyLots?.toLocaleString()}
                                    </td>
                                    <td className="py-2.5 text-right font-mono text-slate-400 whitespace-nowrap">
                                      -{broker.sellLots?.toLocaleString()}
                                    </td>
                                    <td className="py-2.5 text-right font-mono font-bold text-rose-400 whitespace-nowrap">
                                      +{broker.netLots?.toLocaleString()} 張
                                    </td>
                                    <td className="py-2.5 text-right font-mono font-black text-rose-300 pr-2 whitespace-nowrap">
                                      <span className="inline-block px-2 py-0.5 rounded-lg bg-rose-500/20 border border-rose-500/40 whitespace-nowrap">
                                        {broker.netAmountFormatted}
                                      </span>
                                    </td>
                                    <td className="py-2.5 text-right font-mono text-slate-400 whitespace-nowrap">
                                      {broker.totalAmountFormatted}
                                    </td>
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                          </div>
                        </div>
                      )}

                      {/* Tab 3: 賣超前 5 名主力券商 */}
                      {activeTab === 'topSell' && (
                        <div className="mt-3 space-y-3">
                          {/* Mobile Card Layout (md:hidden) */}
                          <div className="space-y-2.5 md:hidden">
                            {brokerSummary.topSellBrokers?.map((broker, idx) => (
                              <div
                                key={idx}
                                className="p-3 rounded-2xl bg-slate-900 border border-slate-800 space-y-2.5"
                              >
                                <div className="flex items-center justify-between gap-2 border-b border-slate-800/80 pb-2">
                                  <div className="flex items-center gap-2 min-w-0">
                                    <span className="w-5 h-5 rounded-full bg-emerald-500/20 text-emerald-400 text-[10px] font-mono font-bold flex items-center justify-center flex-shrink-0">
                                      -{idx + 1}
                                    </span>
                                    <span className="font-bold text-white text-sm truncate">{broker.name}</span>
                                  </div>
                                  <span className="text-xs font-black font-mono px-2 py-0.5 rounded-lg bg-emerald-500/20 text-emerald-300 border border-emerald-500/40 whitespace-nowrap flex-shrink-0">
                                    {broker.netAmountFormatted}
                                  </span>
                                </div>
                                <div className="grid grid-cols-3 gap-1.5 text-center text-xs font-mono">
                                  <div className="p-2 rounded-xl bg-slate-950/70 border border-slate-850">
                                    <div className="text-[10px] text-slate-500 font-sans whitespace-nowrap">買進</div>
                                    <div className="text-slate-400 font-medium mt-0.5 whitespace-nowrap">+{broker.buyLots?.toLocaleString()}</div>
                                  </div>
                                  <div className="p-2 rounded-xl bg-slate-950/70 border border-slate-850">
                                    <div className="text-[10px] text-slate-500 font-sans whitespace-nowrap">賣出</div>
                                    <div className="text-emerald-400 font-bold mt-0.5 whitespace-nowrap">-{broker.sellLots?.toLocaleString()}</div>
                                  </div>
                                  <div className="p-2 rounded-xl bg-slate-950/70 border border-slate-850">
                                    <div className="text-[10px] text-slate-500 font-sans whitespace-nowrap">淨賣超</div>
                                    <div className="text-emerald-400 font-black mt-0.5 whitespace-nowrap">{broker.netLots?.toLocaleString()} 張</div>
                                  </div>
                                </div>
                              </div>
                            ))}
                          </div>

                          {/* Desktop Table (hidden md:block) */}
                          <div className="hidden md:block overflow-x-auto">
                            <table className="w-full min-w-[720px] text-left text-xs text-slate-300 whitespace-nowrap">
                              <thead>
                                <tr className="border-b border-slate-800 text-[11px] text-slate-500 font-semibold">
                                  <th className="pb-2 pl-2 whitespace-nowrap">主力賣超券商分點</th>
                                  <th className="pb-2 text-right whitespace-nowrap">買進張數</th>
                                  <th className="pb-2 text-right whitespace-nowrap">賣出張數</th>
                                  <th className="pb-2 text-right font-bold text-emerald-400 whitespace-nowrap">淨賣超張數</th>
                                  <th className="pb-2 text-right font-bold text-emerald-300 pr-2 whitespace-nowrap">淨賣超金額</th>
                                  <th className="pb-2 text-right whitespace-nowrap">總成交金額</th>
                                </tr>
                              </thead>
                              <tbody className="divide-y divide-slate-800/60">
                                {brokerSummary.topSellBrokers?.map((broker, idx) => (
                                  <tr key={idx} className="hover:bg-slate-850/60 transition">
                                    <td className="py-2.5 pl-2 font-bold text-white flex items-center gap-2 whitespace-nowrap">
                                      <span className="w-5 h-5 rounded-full bg-emerald-500/20 text-emerald-400 text-[10px] font-mono font-bold flex items-center justify-center flex-shrink-0">
                                        -{idx + 1}
                                      </span>
                                      <span className="whitespace-nowrap">{broker.name}</span>
                                    </td>
                                    <td className="py-2.5 text-right font-mono text-slate-400 whitespace-nowrap">
                                      +{broker.buyLots?.toLocaleString()}
                                    </td>
                                    <td className="py-2.5 text-right font-mono text-emerald-400 whitespace-nowrap">
                                      -{broker.sellLots?.toLocaleString()}
                                    </td>
                                    <td className="py-2.5 text-right font-mono font-bold text-emerald-400 whitespace-nowrap">
                                      {broker.netLots?.toLocaleString()} 張
                                    </td>
                                    <td className="py-2.5 text-right font-mono font-black text-emerald-300 pr-2 whitespace-nowrap">
                                      <span className="inline-block px-2 py-0.5 rounded-lg bg-emerald-500/20 border border-emerald-500/40 whitespace-nowrap">
                                        {broker.netAmountFormatted}
                                      </span>
                                    </td>
                                    <td className="py-2.5 text-right font-mono text-slate-400 whitespace-nowrap">
                                      {broker.totalAmountFormatted}
                                    </td>
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                          </div>
                        </div>
                      )}
                    </div>
                  </div>
                ) : (
                  <div className="py-8 text-center text-xs text-slate-500">
                    <p>目前查無此檔個股之 5 日主力分點券商交易資料（可能為休市、甫上市或連線等待中）。</p>
                  </div>
                )}
              </section>

              {/* --------------------------------------------------------------------- */}
              {/* 3. 三大法人近 10 日籌碼進出紀錄（依日期分組彙總）                       */}
              {/* --------------------------------------------------------------------- */}
              {dailyChips.length > 0 && (
                <section className="rounded-3xl bg-slate-950/80 border border-slate-800 p-5 shadow-lg">
                  <div className="flex flex-wrap items-center justify-between gap-2 mb-4">
                    <h4 className="text-sm font-bold text-white flex items-center gap-2">
                      <BarChart3 className="w-4 h-4 text-rose-400" />
                      <span>三大法人近 10 個交易日每日籌碼進出彙總</span>
                    </h4>
                    <span className="text-[11px] text-slate-400 font-mono">
                      單位：張數・依日期合併外資/投信/自營商
                    </span>
                  </div>

                  {/* 10-Day Institutional Totals */}
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 mb-4 text-xs">
                    <div className="p-2.5 rounded-xl bg-slate-900 border border-slate-800">
                      <span className="text-[10px] text-slate-500 block">外資 10 日累計</span>
                      <span
                        className={`text-sm font-black font-mono ${
                          chip10DaysTotals.foreignNet > 0
                            ? 'text-rose-400'
                            : chip10DaysTotals.foreignNet < 0
                            ? 'text-emerald-400'
                            : 'text-slate-400'
                        }`}
                      >
                        {chip10DaysTotals.foreignNet > 0 ? '+' : ''}
                        {chip10DaysTotals.foreignNet.toLocaleString()} 張
                      </span>
                    </div>

                    <div className="p-2.5 rounded-xl bg-slate-900 border border-slate-800">
                      <span className="text-[10px] text-slate-500 block">投信 10 日累計</span>
                      <span
                        className={`text-sm font-black font-mono ${
                          chip10DaysTotals.trustNet > 0
                            ? 'text-rose-400'
                            : chip10DaysTotals.trustNet < 0
                            ? 'text-emerald-400'
                            : 'text-slate-400'
                        }`}
                      >
                        {chip10DaysTotals.trustNet > 0 ? '+' : ''}
                        {chip10DaysTotals.trustNet.toLocaleString()} 張
                      </span>
                    </div>

                    <div className="p-2.5 rounded-xl bg-slate-900 border border-slate-800">
                      <span className="text-[10px] text-slate-500 block">自營商 10 日累計</span>
                      <span
                        className={`text-sm font-black font-mono ${
                          chip10DaysTotals.dealerNet > 0
                            ? 'text-rose-400'
                            : chip10DaysTotals.dealerNet < 0
                            ? 'text-emerald-400'
                            : 'text-slate-400'
                        }`}
                      >
                        {chip10DaysTotals.dealerNet > 0 ? '+' : ''}
                        {chip10DaysTotals.dealerNet.toLocaleString()} 張
                      </span>
                    </div>

                    <div className="p-2.5 rounded-xl bg-slate-900 border border-slate-800">
                      <span className="text-[10px] text-slate-500 block">三大法人 10 日總計</span>
                      <span
                        className={`text-sm font-black font-mono ${
                          chip10DaysTotals.totalNet > 0
                            ? 'text-rose-400'
                            : chip10DaysTotals.totalNet < 0
                            ? 'text-emerald-400'
                            : 'text-slate-400'
                        }`}
                      >
                        {chip10DaysTotals.totalNet > 0 ? '+' : ''}
                        {chip10DaysTotals.totalNet.toLocaleString()} 張
                      </span>
                    </div>
                  </div>

                  <div className="overflow-x-auto">
                    <table className="w-full min-w-[500px] text-left text-xs whitespace-nowrap">
                      <thead>
                        <tr className="border-b border-slate-800 text-[11px] text-slate-400 bg-slate-900/60">
                          <th className="py-2.5 px-3 rounded-l-lg">交易日期</th>
                          <th className="py-2.5 px-3 text-right">外資 (張)</th>
                          <th className="py-2.5 px-3 text-right">投信 (張)</th>
                          <th className="py-2.5 px-3 text-right">自營商 (張)</th>
                          <th className="py-2.5 px-3 text-right font-bold text-white rounded-r-lg">
                            三大法人合計 (張)
                          </th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-850">
                        {dailyChips.map((day) => {
                          const isForeignBuy = day.foreignNet > 0;
                          const isTrustBuy = day.trustNet > 0;
                          const isDealerBuy = day.dealerNet > 0;
                          const isTotalBuy = day.totalNet > 0;

                          return (
                            <tr key={day.date} className="hover:bg-slate-900/50 transition-colors">
                              <td className="py-2.5 px-3 font-mono text-slate-300 font-medium">
                                {day.date}
                              </td>
                              <td
                                className={`py-2.5 px-3 text-right font-mono font-semibold ${
                                  day.foreignNet === 0
                                    ? 'text-slate-500'
                                    : isForeignBuy
                                    ? 'text-rose-400'
                                    : 'text-emerald-400'
                                }`}
                              >
                                {day.foreignNet > 0 ? '+' : ''}
                                {day.foreignNet.toLocaleString()}
                              </td>
                              <td
                                className={`py-2.5 px-3 text-right font-mono font-semibold ${
                                  day.trustNet === 0
                                    ? 'text-slate-500'
                                    : isTrustBuy
                                    ? 'text-rose-400'
                                    : 'text-emerald-400'
                                }`}
                              >
                                {day.trustNet > 0 ? '+' : ''}
                                {day.trustNet.toLocaleString()}
                              </td>
                              <td
                                className={`py-2.5 px-3 text-right font-mono font-semibold ${
                                  day.dealerNet === 0
                                    ? 'text-slate-500'
                                    : isDealerBuy
                                    ? 'text-rose-400'
                                    : 'text-emerald-400'
                                }`}
                              >
                                {day.dealerNet > 0 ? '+' : ''}
                                {day.dealerNet.toLocaleString()}
                              </td>
                              <td
                                className={`py-2.5 px-3 text-right font-mono font-black ${
                                  day.totalNet === 0
                                    ? 'text-slate-400'
                                    : isTotalBuy
                                    ? 'text-rose-400 bg-rose-500/10'
                                    : 'text-emerald-400 bg-emerald-500/10'
                                }`}
                              >
                                {day.totalNet > 0 ? '+' : ''}
                                {day.totalNet.toLocaleString()}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                      <tfoot>
                        <tr className="border-t-2 border-slate-700 bg-slate-900/80 font-bold text-xs">
                          <td className="py-2.5 px-3 text-slate-300">近 10 日合計</td>
                          <td
                            className={`py-2.5 px-3 text-right font-mono ${
                              chip10DaysTotals.foreignNet > 0
                                ? 'text-rose-400'
                                : chip10DaysTotals.foreignNet < 0
                                ? 'text-emerald-400'
                                : 'text-slate-400'
                            }`}
                          >
                            {chip10DaysTotals.foreignNet > 0 ? '+' : ''}
                            {chip10DaysTotals.foreignNet.toLocaleString()}
                          </td>
                          <td
                            className={`py-2.5 px-3 text-right font-mono ${
                              chip10DaysTotals.trustNet > 0
                                ? 'text-rose-400'
                                : chip10DaysTotals.trustNet < 0
                                ? 'text-emerald-400'
                                : 'text-slate-400'
                            }`}
                          >
                            {chip10DaysTotals.trustNet > 0 ? '+' : ''}
                            {chip10DaysTotals.trustNet.toLocaleString()}
                          </td>
                          <td
                            className={`py-2.5 px-3 text-right font-mono ${
                              chip10DaysTotals.dealerNet > 0
                                ? 'text-rose-400'
                                : chip10DaysTotals.dealerNet < 0
                                ? 'text-emerald-400'
                                : 'text-slate-400'
                            }`}
                          >
                            {chip10DaysTotals.dealerNet > 0 ? '+' : ''}
                            {chip10DaysTotals.dealerNet.toLocaleString()}
                          </td>
                          <td
                            className={`py-2.5 px-3 text-right font-mono font-black ${
                              chip10DaysTotals.totalNet > 0
                                ? 'text-rose-400'
                                : chip10DaysTotals.totalNet < 0
                                ? 'text-emerald-400'
                                : 'text-slate-400'
                            }`}
                          >
                            {chip10DaysTotals.totalNet > 0 ? '+' : ''}
                            {chip10DaysTotals.totalNet.toLocaleString()}
                          </td>
                        </tr>
                      </tfoot>
                    </table>
                  </div>
                </section>
              )}
            </>
          ) : null}
        </div>

        {/* Modal Footer */}
        <div className="p-4 bg-slate-950/90 border-t border-slate-800 flex items-center justify-between text-xs text-slate-500">
          <span>數據來源：台灣證券交易所 MIS 即時撮合與 FinMind 券商大數據</span>
          <button
            onClick={onClose}
            className="px-4 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs font-bold transition"
          >
            關閉視窗
          </button>
        </div>
      </div>
    </div>
  );
}
