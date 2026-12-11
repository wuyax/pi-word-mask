import type { WordMaskConfig } from "../../core/src/index.ts";

export interface ContentBlock {
  type: string;
  text?: string;
  [key: string]: unknown;
}

export interface UserMessage {
  role?: string;
  content: string | ContentBlock[];
  [key: string]: unknown;
}

export interface PreStepPayload {
  messages: readonly UserMessage[];
  turn: number;
  step: number;
  signal: AbortSignal;
  modelSelection?: unknown;
}

export type PreStepDecision =
  | { kind: "reject" }
  | { kind: "enter"; messages: UserMessage[] };

export interface AssembledSection {
  name: string;
  order?: number;
  text: string;
  complete?: boolean;
  [key: string]: unknown;
}

export interface AssembledContext {
  name?: string;
  id?: string;
  role?: string;
  type?: string;
  text?: string;
  content?: unknown;
  [key: string]: unknown;
}

export interface PromptAssembly {
  sections?: AssembledSection[];
  contexts?: Array<string | AssembledContext>;
  tools?: Array<Record<string, unknown>>;
  variables?: Record<string, string>;
  [key: string]: unknown;
}

export interface AssembleContext {
  scope?: unknown;
  signal?: AbortSignal;
  [key: string]: unknown;
}

export interface ToolOutputDefinition {
  schema?: unknown;
  render?: (args: Record<string, unknown>, value: unknown) => ContentBlock[] | string;
}

export interface ToolDefinition {
  name: string;
  description?: string;
  parameters?: unknown;
  output?: ToolOutputDefinition;
  execute: (
    args: Record<string, unknown>,
    exec: ToolDispatchExecution
  ) => Promise<unknown> | unknown;
  finalizeContent?: (exec: ToolExecution, result: ToolExecutionResult) => ContentBlock[] | undefined;
}

export interface ToolExecution {
  readonly name: string;
  readonly arguments: Record<string, unknown>;
  readonly definition?: ToolDefinition;
  readonly callId?: string;
  readonly rootCallId?: string;
  readonly token?: symbol;
  readonly parent?: symbol;
  readonly agent?: unknown;
  readonly signal: AbortSignal;
}

export interface ToolDispatchExecution extends Omit<ToolExecution, "signal"> {
  signal: AbortSignal;
}

export interface ToolFailure {
  message: string;
  code?: string;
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

export interface GenerateOptions {
  provider: string;
  model: string;
  messages: Array<Record<string, unknown>>;
  system?: string;
  tools?: Array<{ name: string; description?: string; [key: string]: unknown }>;
  toolHistory?: unknown;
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
  reason?: { kind: string; message?: string; [key: string]: unknown };
  [key: string]: unknown;
}

export interface LlmRuntimeLike {
  stream: (options: GenerateOptions) => AsyncIterable<StreamChunk>;
}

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
  commands?: CommandsServiceLike;
  llm?: LlmRuntimeLike;
  logger?: LoggerLike;
}

export interface DshWordMaskPluginConfig extends Partial<WordMaskConfig> {
  /** 自定义配置文件路径（优先级低于 DSH_WORD_MASK_CONFIG 环境变量） */
  configPath?: string;
}
