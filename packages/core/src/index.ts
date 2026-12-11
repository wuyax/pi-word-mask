export {
  BUILTIN_RULES,
  DEFAULT_TERMS,
  type PatternRule,
} from "./rules.ts";

export {
  TOKEN_SOURCE,
  TOKEN_RE,
  truncate,
  safeSerialize,
  safeEquals,
  containsMaskToken,
} from "./utils.ts";

export {
  DEFAULT_PI_RESTORE_TOOLS,
  DEFAULT_RESTORE_TOOLS,
  DEFAULT_DSH_RESTORE_TOOLS,
  defaultConfigPath,
  readConfigFile,
  MaskEngine,
  type LlmGuardMode,
  type WordMaskConfig,
  type MaskEngineOptions,
} from "./engine.ts";

export {
  executeWordMaskCommand,
  type WordMaskCommandResult,
} from "./commands.ts";
