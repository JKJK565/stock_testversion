// =========================================================================
// 全站唯一出場規則純函式模組 (v5.6.3)
// 純數學計算、零網路請求、零全域狀態，前後端與未來回測共用
// =========================================================================

export interface InitialStopLossParams {
  price: number;
  ma20?: number | null;
  atr20?: number | null;
}

export type ExitStopStage = 'INITIAL' | 'BREAKEVEN' | 'TRAILING';

export type ExitSignalType =
  | 'NONE'
  | 'HARD_STOP'
  | 'BREAKEVEN_STOP'
  | 'TRAILING_STOP'
  | 'TIME_STOP';

export interface PositionExitParams {
  entryPrice: number;
  currentPrice: number;
  highestPriceSinceEntry: number;
  initialStopPrice: number;
  holdingTradingDays: number;
}

export interface PositionExitEvaluation {
  effectiveStopPrice: number;
  stopStage: ExitStopStage;
  exitSignal: ExitSignalType;
  exitReason: string | null;
}

/**
 * 統一全站初始硬停損計算 (v5.6.1)：
 * - 若傳入有效 atr20 > 0：Math.max(price * 0.92, price - 2 * atr20)（依個股波動度給空間，硬下限維持 -8%）
 * - 若未傳入 atr20：退回原有 Math.max(Math.min(ma20 * 0.97, price * 0.95), price * 0.92)
 * - 防呆保證：回傳值永遠嚴格小於 price（四捨五入至小數第 2 位）
 */
export function computeInitialStopLoss({ price, ma20, atr20 }: InitialStopLossParams): number {
  if (!Number.isFinite(price) || price <= 0) {
    return 0;
  }

  const floor8Pct = price * 0.92;
  const hasValidAtr20 = typeof atr20 === 'number' && Number.isFinite(atr20) && atr20 > 0;

  let boundedStop: number;
  if (hasValidAtr20) {
    boundedStop = Math.max(floor8Pct, price - 2 * atr20);
  } else {
    const hasValidMa20 = typeof ma20 === 'number' && Number.isFinite(ma20) && ma20 > 0;
    const rawStop = hasValidMa20
      ? Math.min(ma20 * 0.97, price * 0.95)
      : price * 0.95;
    boundedStop = Math.max(rawStop, floor8Pct);
  }

  if (boundedStop >= price) {
    boundedStop = price * 0.95;
  }

  let rounded = Number(boundedStop.toFixed(2));
  if (rounded >= price) {
    rounded = Number(Math.max(0.01, price - 0.01).toFixed(2));
  }
  return rounded;
}

/**
 * 評估持股部位之動態防守價與出場訊號 (v5.6.2)：
 * - 保本上移 (Breakeven)：波段曾獲利達 +8% (highest >= entry * 1.08) → 防守價上移至至少 entry * 1.005
 * - 移動停利 (Trailing Stop)：波段曾獲利達 +15% (highest >= entry * 1.15) → 防守價上移至 max(entry * 1.005, highest * 0.93)
 * - 時間停損 (Time Stop)：持有 >= 15 個交易日且在成本 ±2% 內盤整
 */
export function evaluatePositionExit({
  entryPrice,
  currentPrice,
  highestPriceSinceEntry,
  initialStopPrice,
  holdingTradingDays,
}: PositionExitParams): PositionExitEvaluation {
  const safeEntry = Number.isFinite(entryPrice) && entryPrice > 0 ? entryPrice : 0;
  const safeCurrent = Number.isFinite(currentPrice) && currentPrice > 0 ? currentPrice : safeEntry;
  const safeHighestInput =
    Number.isFinite(highestPriceSinceEntry) && highestPriceSinceEntry > 0
      ? highestPriceSinceEntry
      : 0;
  const safeInitialStop =
    Number.isFinite(initialStopPrice) && initialStopPrice > 0 ? initialStopPrice : 0;
  const safeDays =
    Number.isFinite(holdingTradingDays) && holdingTradingDays > 0 ? holdingTradingDays : 0;

  const highest = Math.max(safeEntry, safeCurrent, safeHighestInput);

  let stopStage: ExitStopStage = 'INITIAL';
  let dynamicStop = safeInitialStop;

  if (safeEntry > 0) {
    const breakevenFloor = safeEntry * 1.005;
    if (highest >= safeEntry * 1.15) {
      stopStage = 'TRAILING';
      dynamicStop = Math.max(breakevenFloor, highest * 0.93);
    } else if (highest >= safeEntry * 1.08) {
      stopStage = 'BREAKEVEN';
      dynamicStop = breakevenFloor;
    }
  }

  const effectiveStopPrice = Number(Math.max(safeInitialStop, dynamicStop).toFixed(2));

  // 出場訊號優先順序
  if (safeCurrent > 0 && effectiveStopPrice > 0 && safeCurrent <= effectiveStopPrice) {
    if (stopStage === 'TRAILING') {
      return {
        effectiveStopPrice,
        stopStage,
        exitSignal: 'TRAILING_STOP',
        exitReason: '觸及移動停利防守價，建議鎖利出場',
      };
    }
    if (stopStage === 'BREAKEVEN') {
      return {
        effectiveStopPrice,
        stopStage,
        exitSignal: 'BREAKEVEN_STOP',
        exitReason: '回測保本防守價，保護本金出場',
      };
    }
    return {
      effectiveStopPrice,
      stopStage,
      exitSignal: 'HARD_STOP',
      exitReason: '跌破初始硬停損價，嚴格執行停損',
    };
  }

  if (
    safeDays >= 15 &&
    safeEntry > 0 &&
    Math.abs((safeCurrent - safeEntry) / safeEntry) <= 0.02
  ) {
    return {
      effectiveStopPrice,
      stopStage,
      exitSignal: 'TIME_STOP',
      exitReason: '持有滿 15 個交易日仍在成本 ±2% 內盤整，資金效率偏低建議換股',
    };
  }

  return {
    effectiveStopPrice,
    stopStage,
    exitSignal: 'NONE',
    exitReason: null,
  };
}
