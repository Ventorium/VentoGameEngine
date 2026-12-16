/**
 * `@ventogame/rpg` — P4 武侠回合制 RPG 业务框架（RPG Framework / 业务层）。
 *
 * 纯 TypeScript、确定性、数据驱动、可序列化；只依赖 `@ventogame/core`。
 * 不依赖 Runtime Core 主循环、平台 API、图形、输入、音频、网络、外部存储、定时器、随机数与系统时间。
 */

export * from './types';
export * from './validate';
export { TileMap, PathWalker, createTileMap, validateProjection, validatePathOptions, assertWalkable } from './tilemap';
export type {
  ProjectionMode,
  ProjectionOptions,
  TileMapProjection,
  TileDef,
  MapMarkerKind,
  MapMarkerDef,
  MapMarker,
  TileMapDef,
  PathOptions,
  WorldPoint,
  WalkStepMoved,
  WalkStepBlocked,
  WalkStepIdle,
  WalkStepResult,
} from './tilemap';
export {
  createCharacter,
  deriveCharacterStats,
  clampCharacterVitals,
  expToNextLevel,
  grantExperience,
  changeGold,
  addStatusMod,
  removeStatusMod,
  validateCharacterState,
  validateStatusMods,
} from './character';
export {
  validateItemCatalog,
  createInventory,
  validateInventoryState,
  countItem,
  hasItem,
  addItem,
  removeItem,
  useItem,
  equipItem,
  unequipItem,
  isInventoryFull,
} from './inventory';
export { validateSkillCatalog } from './skill';
export {
  validateDialogueGraph,
  validateDialogueCondition,
  validateDialogueEffect,
  validateDialogueVariables,
  createDialogueVariables,
  evaluateDialogueCondition,
  applyVariableEffect,
  serializeDialogueVariables,
  cloneDialogueVariables,
  DialogueSession,
} from './dialogue';
export type {
  DialogueVarValue,
  DialogueCompareOp,
  DialogueCondition,
  DialogueEffect,
  DialogueChoiceDef,
  DialogueNodeDef,
  DialogueGraphDef,
  DialogueConditionContext,
  DialogueHistoryEntry,
  DialogueResult,
  DialogueChoiceView,
  DialogueView,
  DialogueHost,
  DialogueSessionOptions,
  DialogueSessionSnapshot,
  DialogueVariables,
} from './dialogue';
export {
  validateQuestCatalog,
  createQuestLog,
  getQuestStatus,
  getQuestProgress,
  isQuestReady,
  canAcceptQuest,
  acceptQuest,
  applyQuestEvent,
  completeQuest,
  claimQuestReward,
  failQuest,
  validateQuestLogState,
  cloneQuestLog,
} from './quest';
export type {
  QuestProgressDelta,
  QuestEventResult,
  QuestCompleteResult,
  QuestRewardClaimResult,
} from './quest';
export {
  nextRandom,
  rollCrit,
  CombatEngine,
  restoreCombat,
  normalizedReward,
} from './combat';
export type {
  CombatSide,
  CombatStatus,
  CombatantSetup,
  CombatSetup,
  CombatantState,
  CombatLogCombatStart,
  CombatLogRoundStart,
  CombatLogTurnStart,
  CombatLogAttack,
  CombatLogSkillTarget,
  CombatLogSkill,
  CombatLogItem,
  CombatLogDefend,
  CombatLogFlee,
  CombatLogDefeated,
  CombatLogCombatEnd,
  CombatLogEvent,
  CombatState,
  CombatActionInput,
  CombatActionOutcome,
  CombatRestoreContext,
  RandomStep,
} from './combat';
export {
  RPG_SAVE_VERSION,
  stableStringify,
  validateSaveState,
  createSave,
  loadSave,
  MemorySaveStorage,
  cloneSaveState,
} from './save';
export type { RpgSaveState, RpgSaveData, SaveMapInfo, SaveValidationContext, SaveStorage } from './save';
export { RpgGame, createRpgGame } from './game';
export type {
  EnemyDef,
  NpcDef,
  RpgCombatDefaults,
  RpgGameDefs,
  RpgGameOptions,
  RpgGameState,
  MoveOptions,
  MoveStep,
  ReachedMarker,
  MoveResult,
  InteractDialogueResult,
  InteractCombatResult,
  InteractPointResult,
  InteractExitResult,
  InteractNoneResult,
  InteractResult,
  QuestTurnInResult,
  AutoCompletedQuest,
  QuestEventOutcome,
  CombatEndResult,
  RpgEvent,
} from './game';
export { createWuxiaSampleDefs, WUXIA_SAMPLE_POINTS } from './data';
