import type { WordMaskConfig } from "../../core/src/index.ts";

export interface ContentBlock {
  type: string;
  text?: string;
  arguments?: string;
  [key: string]: unknown;
}

export interface UserMessage {
  role?: string;
  content: string | ContentBlock[];
  [key: string]: unknown;
}

export interface ToolSchemaLike {
  name: string;
  description?: string;
  parameters?: unknown;
  [key: string]: unknown;
}

export interface ToolHistoryLike {
  tools?: ToolSchemaLike[];
  updates?: Array<{
    messageId?: unknown;
    additions?: ToolSchemaLike[];
    [key: string]: unknown;
  }>;
  [key: string]: unknown;
}

export interface GenerateOptions {
  provider: string;
  model: string;
  messages: Array<Record<string, unknown>>;
  system?: string;
  tools?: ToolSchemaLike[];
  toolHistory?: ToolHistoryLike;
  temperature?: number;
  maxTokens?: number;
  stop?: string[];
  signal?: AbortSignal;
  sessionId?: string;
  purpose?: string;
  [key: string]: unknown;
}

export interface StreamChunk {
  type: string;
  reason?: {
    kind: string;
    message?: string;
    failure?: {
      message: string;
      code: string;
      [key: string]: unknown;
    };
    [key: string]: unknown;
  };
  block?: ContentBlock;
  [key: string]: unknown;
}

export interface LlmRuntimeLike {
  stream: (options: GenerateOptions) => AsyncIterable<StreamChunk>;
}

/**
 * `tools/post-execute` 只读执行对象的最小形状。
 * DSH 的 `ToolDispatchExecution` / `ToolRunContext` 不提供 `definition`，
 * 这里也不再声明它。
 */
export interface ToolExecution {
  readonly name: string;
  readonly arguments: unknown;
  readonly signal: AbortSignal;
  [key: string]: unknown;
}

export interface ToolFailure {
  message: string;
  code?: string;
  info?: {
    name: string;
    code: string;
    reason?: string;
  };
  [key: string]: unknown;
}

export interface ToolExecutionSuccess {
  readonly isError: false;
  readonly value: unknown;
  readonly content: ContentBlock[];
  readonly error?: never;
  readonly meta?: unknown;
  readonly additionalContexts?: UserMessage[];
  readonly concludesTurn?: true;
}

export interface ToolExecutionFailure {
  readonly isError: true;
  readonly error: ToolFailure;
  readonly value?: never;
  readonly content: ContentBlock[];
  readonly meta?: unknown;
  readonly additionalContexts?: UserMessage[];
  readonly concludesTurn?: never;
}

export type ToolExecutionResult = ToolExecutionSuccess | ToolExecutionFailure;

export type PostToolDecision =
  | {
      kind: "accept";
      content?: ContentBlock[];
      value?: never;
      additionalContexts?: UserMessage[];
    }
  | {
      kind: "accept";
      value: unknown;
      content?: never;
      additionalContexts?: UserMessage[];
    }
  | {
      kind: "block";
      feedback: ContentBlock[];
      info?: unknown;
      additionalContexts?: UserMessage[];
    };

export interface CommandInvocation {
  agent?: unknown;
  rawInput?: string;
}

export interface CommandResult {
  kind: "success" | "error";
  text?: string;
}

export interface CommandRegistration {
  definitionId?: string;
  name: string;
  description: string;
  input?: { hint?: string };
  recordInput?: boolean;
  handler: (invocation: CommandInvocation) => Promise<CommandResult> | CommandResult;
}

export interface CommandsServiceLike {
  register: (def: CommandRegistration) => (() => void) | void;
}

export interface LoggerLike {
  info?: (...args: unknown[]) => void;
  warn?: (...args: unknown[]) => void;
  error?: (...args: unknown[]) => void;
}

export interface CordisContextLike {
  on: (event: string, listener: (...args: any[]) => any) => (() => void) | void;
  /** Cordis 的可选 service 访问方式；直接读 ctx.commands 会在未 inject 时抛错。 */
  get?: (name: string) => unknown;
  commands?: CommandsServiceLike;
  llm?: LlmRuntimeLike;
  logger?: LoggerLike;
}

export interface DshWordMaskPluginConfig extends Partial<WordMaskConfig> {
  /** 自定义配置文件路径（优先级低于 DSH_WORD_MASK_CONFIG 环境变量） */
  configPath?: string;
}
