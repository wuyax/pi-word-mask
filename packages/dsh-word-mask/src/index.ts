import * as os from "node:os";
import * as path from "node:path";
import {
  DEFAULT_DSH_RESTORE_TOOLS,
  MaskEngine,
  containsMaskToken,
  executeWordMaskCommand,
  safeEquals,
} from "../../core/src/index.ts";
import type {
  CommandsServiceLike,
  ContentBlock,
  CordisContextLike,
  DshWordMaskPluginConfig,
  GenerateOptions,
  LlmRuntimeLike,
  LoggerLike,
  PostToolDecision,
  StreamChunk,
  ToolExecution,
  ToolExecutionResult,
  ToolHistoryLike,
  ToolSchemaLike,
} from "./types.ts";

export const name = "dsh-word-mask";

const STRUCTURAL_KEYS = new Set([
  "role",
  "type",
  "id",
  "callId",
  "toolCallId",
  "name",
  "toolName",
]);

export function defaultDshConfigPath(overridePath?: string): string {
  if (process.env.DSH_WORD_MASK_CONFIG) {
    return path.resolve(process.env.DSH_WORD_MASK_CONFIG);
  }
  if (overridePath) {
    return path.resolve(overridePath);
  }
  return path.join(os.homedir(), ".dsh", "word-mask.json");
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Cordis 的 service 必须通过 `ctx.get(name)` 或 `inject` 访问；直接读
 * `ctx.commands` / `ctx.llm` 会在未 inject 时抛错。这里统一做可选访问。
 */
function optionalService<T>(ctx: CordisContextLike, name: string): T | undefined {
  const getter = (ctx as { get?: (key: string) => unknown }).get;
  if (typeof getter === "function") {
    try {
      const value = getter.call(ctx, name);
      if (value !== undefined) return value as T;
    } catch {
      // fall through to direct property access
    }
  }
  try {
    return (ctx as unknown as Record<string, unknown>)[name] as T | undefined;
  } catch {
    return undefined;
  }
}

/**
 * 图片 / 文件附件里的 `attachmentId`、`mediaType`、尺寸等是 provider 解析附件所需的
 * 结构字段，不能被打码；只有用户可见的文件名可能包含敏感信息。
 */
function maskAttachment(engine: MaskEngine, attachment: unknown): unknown {
  if (!isPlainRecord(attachment)) {
    return engine.transformDeep(attachment, "mask");
  }
  const out: Record<string, unknown> = { ...attachment };
  if (typeof attachment.name === "string") {
    const maskedName = engine.mask(attachment.name);
    if (maskedName !== attachment.name) {
      out.name = maskedName;
    }
  }
  return safeEquals(out, attachment) ? attachment : out;
}

function maskContentBlock(engine: MaskEngine, block: unknown): unknown {
  if (typeof block === "string") return engine.mask(block);
  if (!isPlainRecord(block)) return engine.transformDeep(block, "mask");

  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(block)) {
    if (STRUCTURAL_KEYS.has(key) && typeof value === "string") {
      out[key] = value;
    } else if (
      (block.type === "image" || block.type === "file") &&
      key === "attachment"
    ) {
      out[key] = maskAttachment(engine, value);
    } else {
      out[key] = engine.transformDeep(value, "mask");
    }
  }
  return out;
}

function maskMessageEntry(engine: MaskEngine, message: unknown): unknown {
  if (typeof message === "string") return engine.mask(message);
  if (!isPlainRecord(message)) return engine.transformDeep(message, "mask");

  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(message)) {
    if (STRUCTURAL_KEYS.has(key) && typeof value === "string") {
      out[key] = value;
    } else if ((key === "content" || key === "parts" || key === "blocks") && Array.isArray(value)) {
      out[key] = value.map((item) => maskContentBlock(engine, item));
    } else if ((key === "content" || key === "parts" || key === "blocks") && isPlainRecord(value)) {
      out[key] = maskContentBlock(engine, value);
    } else {
      out[key] = engine.transformDeep(value, "mask");
    }
  }
  return out;
}

function maskMessagesList<T>(engine: MaskEngine, messages: readonly T[]): { changed: boolean; messages: T[] } {
  const masked = messages.map((msg) => maskMessageEntry(engine, msg) as T);
  return {
    changed: !safeEquals(masked, messages),
    messages: masked,
  };
}

function maskToolSchema(engine: MaskEngine, tool: ToolSchemaLike): ToolSchemaLike {
  let changed = false;
  const out: ToolSchemaLike = { ...tool };

  if (typeof tool.description === "string") {
    const maskedDescription = engine.mask(tool.description);
    if (maskedDescription !== tool.description) {
      out.description = maskedDescription;
      changed = true;
    }
  }

  if (tool.parameters !== undefined) {
    const maskedParameters = engine.transformDeep(tool.parameters, "mask");
    if (!safeEquals(maskedParameters, tool.parameters)) {
      out.parameters = maskedParameters;
      changed = true;
    }
  }

  return changed ? out : tool;
}

function maskToolSchemas(
  engine: MaskEngine,
  tools: readonly ToolSchemaLike[]
): { changed: boolean; tools: ToolSchemaLike[] } {
  const masked = tools.map((tool) =>
    tool && typeof tool === "object" ? maskToolSchema(engine, tool) : tool
  );
  return { changed: !safeEquals(masked, tools), tools: masked };
}

function maskToolHistory(
  engine: MaskEngine,
  history: ToolHistoryLike
): ToolHistoryLike {
  let changed = false;
  const out: ToolHistoryLike = { ...history };

  if (Array.isArray(history.tools)) {
    const res = maskToolSchemas(engine, history.tools);
    if (res.changed) {
      out.tools = res.tools;
      changed = true;
    }
  }

  if (Array.isArray(history.updates)) {
    let updatesChanged = false;
    const updates = history.updates.map((update) => {
      if (!update || typeof update !== "object") return update;
      if (!Array.isArray(update.additions)) return update;
      const res = maskToolSchemas(engine, update.additions);
      if (!res.changed) return update;
      updatesChanged = true;
      return { ...update, additions: res.tools };
    });
    if (updatesChanged) {
      out.updates = updates;
      changed = true;
    }
  }

  return changed ? out : history;
}

/**
 * 把一次 provider 请求里所有会离开本机的内容都过一遍。
 * 只保留 provider / model / signal / sessionId 这类结构字段。
 */
function maskGenerateOptions(
  engine: MaskEngine,
  options: GenerateOptions
): { changed: boolean; masked: GenerateOptions } {
  let changed = false;
  const patch: Partial<GenerateOptions> = {};

  if (typeof options.system === "string") {
    const maskedSystem = engine.mask(options.system);
    if (maskedSystem !== options.system) {
      changed = true;
      patch.system = maskedSystem;
    }
  }

  if (Array.isArray(options.messages)) {
    const res = maskMessagesList(engine, options.messages);
    if (res.changed) {
      changed = true;
      patch.messages = res.messages;
    }
  }

  if (Array.isArray(options.tools)) {
    const res = maskToolSchemas(engine, options.tools);
    if (res.changed) {
      changed = true;
      patch.tools = res.tools;
    }
  }

  if (options.toolHistory) {
    const maskedHistory = maskToolHistory(engine, options.toolHistory);
    if (!safeEquals(maskedHistory, options.toolHistory)) {
      changed = true;
      patch.toolHistory = maskedHistory;
    }
  }

  if (Array.isArray(options.stop)) {
    let stopChanged = false;
    const stop = options.stop.map((item) => {
      if (typeof item !== "string") return item;
      const masked = engine.mask(item);
      if (masked !== item) stopChanged = true;
      return masked;
    });
    if (stopChanged) {
      changed = true;
      patch.stop = stop;
    }
  }

  if (!changed) {
    return { changed: false, masked: options };
  }
  return {
    changed: true,
    masked: { ...options, ...patch },
  };
}

function createErrorStream(message: string): AsyncIterable<StreamChunk> {
  return {
    async *[Symbol.asyncIterator]() {
      yield {
        type: "finish",
        reason: {
          kind: "error",
          failure: {
            message,
            code: "WORD_MASK_BLOCKED",
          },
        },
      };
    },
  };
}

/**
 * provider 返回的 tool-call 参数里可能带着本会话的占位符。
 * 在 chunk 流离开本插件前，只对白名单工具把占位符还原成真实值，
 * 这样本地工具拿到的是真实参数，而 provider 从未见过明文。
 */
function restoreToolCallBlock(
  engine: MaskEngine,
  block: ContentBlock,
  logger?: LoggerLike
): ContentBlock {
  if (block.type !== "tool-call") return block;
  const toolName = typeof block.name === "string" ? block.name : "";
  if (!toolName || !engine.canRestoreTool(toolName)) return block;

  const rawArguments = block.arguments;
  if (typeof rawArguments !== "string" || !containsMaskToken(rawArguments)) {
    return block;
  }

  try {
    const parsed: unknown = JSON.parse(rawArguments);
    const restored = engine.transformDeep(parsed, "restore");
    if (safeEquals(restored, parsed)) return block;
    const serialized = JSON.stringify(restored);
    return serialized === undefined ? block : { ...block, arguments: serialized };
  } catch {
    logger?.warn?.(
      `[dsh-word-mask] 工具 ${toolName} 的参数不是合法 JSON，未还原其中的占位符`
    );
    return block;
  }
}

/**
 * 只包装响应流，不改变请求流；`block-end` 是 DSH 组装 tool-call 的权威块，
 * 因此在这里还原一次即可。
 */
function restoreToolCallsInStream(
  engine: MaskEngine,
  stream: AsyncIterable<StreamChunk>,
  logger?: LoggerLike
): AsyncIterable<StreamChunk> {
  return {
    async *[Symbol.asyncIterator]() {
      for await (const chunk of stream) {
        if (
          chunk &&
          chunk.type === "block-end" &&
          chunk.block &&
          chunk.block.type === "tool-call"
        ) {
          const restored = restoreToolCallBlock(engine, chunk.block, logger);
          yield restored === chunk.block ? chunk : { ...chunk, block: restored };
        } else {
          yield chunk;
        }
      }
    },
  };
}

/**
 * DeepSeek Harness (dsh) 的 provider-only 文字打码插件。
 *
 * 目标只有一个：发往 provider 的请求中不出现明文。
 * 会话日志、UI、模型上下文可以保留明文，以便用户和模型正常阅读与编辑。
 *
 * 数据流：
 *   用户输入 / 系统提示词 / 历史消息 / 工具结果
 *     --[llm/stream: mask]--> provider（强制闸门）
 *   provider 返回的 tool-call 参数
 *     --[llm/stream: restore]--> 白名单本地工具
 *   本地工具输出
 *     --[tools/post-execute: mask]--> 模型上下文（可选，仅为了减少二次泄露）
 */
export function apply(ctx: CordisContextLike, config: DshWordMaskPluginConfig = {}): void {
  const { configPath, ...overrides } = config ?? {};
  const engine = new MaskEngine({
    configPath: defaultDshConfigPath(configPath),
    defaultRestoreTools: DEFAULT_DSH_RESTORE_TOOLS,
    overrides,
  });

  const sanitizedRequests = new WeakSet<object>();

  // 唯一强制闸门：只要插件处于启用状态，任何发往 provider 的请求都必须先过这里。
  // `mask.payload` 在 DSH 中不再作为关闭闸门的开关，避免配置失误导致明文外发。
  ctx.on(
    "llm/stream",
    function (
      this: LlmRuntimeLike | undefined,
      options: GenerateOptions,
      next: () => AsyncIterable<StreamChunk>
    ): AsyncIterable<StreamChunk> {
      if (
        !engine.isEnabled() ||
        !options ||
        typeof options !== "object" ||
        Array.isArray(options)
      ) {
        return next();
      }

      // 这是本插件自己重新调度进来的请求：外层调用会负责包装响应流，
      // 这里直接继续到真正的 adapter，避免双重包装。
      if (sanitizedRequests.has(options)) {
        return next();
      }

      const logger = optionalService<LoggerLike>(ctx, "logger");
      const { changed, masked } = maskGenerateOptions(engine, options);
      const mode = engine.getLlmGuardMode();

      if (!changed) {
        // 请求本身不含明文，但响应里仍可能有需要还原的 tool-call 占位符。
        return restoreToolCallsInStream(engine, next(), logger);
      }

      if (mode === "warn") {
        const msg =
          "[dsh-word-mask] llm/stream 检测到未打码敏感信息，已打码后放行（warn 模式不再发送明文）";
        if (logger?.warn) logger.warn(msg);
        else console.warn(msg);
      }

      if (mode === "block") {
        return createErrorStream(
          "[dsh-word-mask] 检测到未打码敏感信息，已拦截发往模型的请求"
        );
      }

      const llmService = optionalService<LlmRuntimeLike>(ctx, "llm");
      const runtime: LlmRuntimeLike | null =
        this && typeof this.stream === "function"
          ? this
          : llmService && typeof llmService.stream === "function"
            ? llmService
            : null;

      if (!runtime) {
        const msg =
          "[dsh-word-mask] llm/stream 检测到未打码敏感信息但宿主未提供可重调度 runtime.stream，已阻断请求防止明文泄露";
        if (logger?.warn) logger.warn(msg);
        else console.warn(msg);
        return createErrorStream(msg);
      }

      sanitizedRequests.add(masked);
      return restoreToolCallsInStream(engine, runtime.stream(masked), logger);
    }
  );

  // 工具输出回到模型前打码；这是可选的纵深防御。
  // provider 侧仍由 llm/stream 兜底，因此即使这里被关闭也不会把明文发给 provider。
  ctx.on(
    "tools/post-execute",
    async (
      _exec: ToolExecution,
      result: ToolExecutionResult,
      next: () => Promise<PostToolDecision>
    ): Promise<PostToolDecision> => {
      const decision = await next();
      if (!engine.canMaskToolResults() || !decision) {
        return decision;
      }

      let changed = false;
      let maskedAdditionalContexts = decision.additionalContexts;
      if (Array.isArray(decision.additionalContexts)) {
        const res = maskMessagesList(engine, decision.additionalContexts);
        if (res.changed) {
          changed = true;
          maskedAdditionalContexts = res.messages;
        }
      }

      if (decision.kind === "block") {
        const maskedFeedback = engine.transformDeep(decision.feedback, "mask");
        if (!safeEquals(maskedFeedback, decision.feedback)) {
          changed = true;
        }
        if (!changed) return decision;
        return {
          ...decision,
          feedback: maskedFeedback,
          ...(maskedAdditionalContexts !== undefined
            ? { additionalContexts: maskedAdditionalContexts }
            : {}),
        };
      }

      if (decision.kind === "accept") {
        if ("value" in decision && decision.value !== undefined) {
          const maskedValue = engine.transformDeep(decision.value, "mask");
          if (!safeEquals(maskedValue, decision.value)) {
            changed = true;
          }
          if (!changed) return decision;
          return {
            kind: "accept",
            value: maskedValue,
            ...(maskedAdditionalContexts !== undefined
              ? { additionalContexts: maskedAdditionalContexts }
              : {}),
          };
        }

        if ("content" in decision && decision.content !== undefined) {
          const maskedContent = engine.transformDeep(decision.content, "mask");
          if (!safeEquals(maskedContent, decision.content)) {
            changed = true;
          }
          if (!changed) return decision;
          return {
            kind: "accept",
            content: maskedContent,
            ...(maskedAdditionalContexts !== undefined
              ? { additionalContexts: maskedAdditionalContexts }
              : {}),
          };
        }

        if (result && result.content !== undefined) {
          const maskedContent = engine.transformDeep(result.content, "mask");
          if (!safeEquals(maskedContent, result.content)) {
            return {
              kind: "accept",
              content: maskedContent,
              ...(maskedAdditionalContexts !== undefined
                ? { additionalContexts: maskedAdditionalContexts }
                : {}),
            };
          }
        }

        if (changed) {
          return {
            kind: "accept",
            ...(maskedAdditionalContexts !== undefined
              ? { additionalContexts: maskedAdditionalContexts }
              : {}),
          };
        }
      }

      return decision;
    }
  );

  // 注册 /word-mask 斜杠命令。
  const commands = optionalService<CommandsServiceLike>(ctx, "commands");
  if (commands && typeof commands.register === "function") {
    commands.register({
      definitionId: "dsh-word-mask:word-mask",
      name: "word-mask",
      description: "文字打码：/word-mask [status|on|off|reload|reset|rules|test <文本>]",
      input: { hint: "[status|on|off|reload|reset|rules|test <文本>]" },
      handler: ({ rawInput }) => {
        const result = executeWordMaskCommand(engine, rawInput ?? "");
        return {
          kind: result.level === "error" ? "error" : "success",
          text: result.text,
        };
      },
    });
  }
}

export default apply;
