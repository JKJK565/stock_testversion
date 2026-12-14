// 共用後端純函式出場規則模組 (單一真實來源)
export {
  computeInitialStopLoss,
  evaluatePositionExit,
  type InitialStopLossParams,
  type ExitStopStage,
  type ExitSignalType,
  type PositionExitParams,
  type PositionExitEvaluation,
} from '../../server/exits';
