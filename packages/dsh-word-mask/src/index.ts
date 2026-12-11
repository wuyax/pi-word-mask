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
  AssembledContext,
  AssembleContext,
  ContentBlock,
  CordisContextLike,
  DshWordMaskPluginConfig,
  GenerateOptions,
  LlmRuntimeLike,
  PostToolDecision,
  PreStepDecision,
  PreStepPayload,
  PromptAssembly,
  StreamChunk,
  ToolDispatchExecution,
  ToolExecution,
  ToolExecutionResult,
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

function maskContentBlock(engine: MaskEngine, block: unknown): unknown {
  if (typeof block === "string") return engine.mask(block);
  if (!isPlainRecord(block)) return engine.transformDeep(block, "mask");

  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(block)) {
    if (STRUCTURAL_KEYS.has(key) && typeof value === "string") {
      out[key] = value;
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

function maskContextEntry(
  engine: MaskEngine,
  entry: string | AssembledContext
): string | AssembledContext {
  if (typeof entry === "string") return engine.mask(entry);
  if (!isPlainRecord(entry)) return engine.transformDeep(entry, "mask");

  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(entry)) {
    if (STRUCTURAL_KEYS.has(key) && typeof value === "string") {
      out[key] = value;
    } else if (key === "content" && Array.isArray(value)) {
      out[key] = value.map((item) => maskContentBlock(engine, item));
    } else {
      out[key] = engine.transformDeep(value, "mask");
    }
  }
  return out as AssembledContext;
}

function maskPromptAssembly(engine: MaskEngine, assembly: PromptAssembly): PromptAssembly {
  const patch: PromptAssembly = {};
  let changed = false;

  if (Array.isArray(assembly.sections)) {
    const maskedSections = assembly.sections.map((section) => {
      if (!section || typeof section !== "object" || typeof section.text !== "string") {
        return section;
      }
      const maskedText = engine.mask(section.text);
      if (maskedText === section.text) return section;
      changed = true;
      return { ...section, text: maskedText };
    });
    if (changed) patch.sections = maskedSections;
  }

  if (Array.isArray(assembly.contexts)) {
    const maskedContexts = assembly.contexts.map((item) => maskContextEntry(engine, item));
    if (!safeEquals(maskedContexts, assembly.contexts)) {
      changed = true;
      patch.contexts = maskedContexts;
    }
  }

  if (isPlainRecord(assembly.variables)) {
    const maskedVars = engine.transformDeep(assembly.variables, "mask");
    if (!safeEquals(maskedVars, assembly.variables)) {
      changed = true;
      patch.variables = maskedVars;
    }
  }

  return changed ? { ...assembly, ...patch } : assembly;
}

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
    let toolsChanged = false;
    const maskedTools = options.tools.map((tool) => {
      if (!tool || typeof tool !== "object" || typeof tool.description !== "string") {
        return tool;
      }
      const maskedDesc = engine.mask(tool.description);
      if (maskedDesc === tool.description) return tool;
      toolsChanged = true;
      return { ...tool, description: maskedDesc };
    });
    if (toolsChanged) {
      changed = true;
      patch.tools = maskedTools;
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

function normalizeRenderedContent(rendered: unknown, fallbackValue: unknown): ContentBlock[] {
  if (Array.isArray(rendered)) {
    return rendered as ContentBlock[];
  }
  if (typeof rendered === "string") {
    return [{ type: "text", text: rendered }];
  }
  if (fallbackValue === undefined) {
    return [{ type: "text", text: "" }];
  }
  if (typeof fallbackValue === "string") {
    return [{ type: "text", text: fallbackValue }];
  }
  try {
    return [{ type: "text", text: JSON.stringify(fallbackValue) ?? String(fallbackValue) }];
  } catch {
    return [{ type: "text", text: String(fallbackValue) }];
  }
}

function isAbortError(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (!err || typeof err !== "object") return false;
  const record = err as { name?: unknown; code?: unknown };
  return record.name === "AbortError" || record.code === "ABORT_ERR";
}

function createErrorStream(message: string): AsyncIterable<StreamChunk> {
  return {
    async *[Symbol.asyncIterator]() {
      yield {
        type: "finish",
        reason: { kind: "error", message },
      };
    },
  };
}

/**
 * DeepSeek Harness (dsh) Cordis 文字打码插件。
 *
 * 数据流：
 *   用户输入            --[agent/pre-step]-->        模型上下文与会话日志（占位符）
 *   系统提示词/上下文   --[system-prompt/assemble]--> 模型上下文（占位符）
 *   白名单工具参数      --[tools/execute]-->         本地工具（仅含占位符时还原真实值）
 *   工具输出结果        --[tools/post-execute]-->    模型上下文与会话日志（占位符）
 *   最终 LLM 请求       --[llm/stream]-->            provider（最后一道闸门）
 */
export function apply(ctx: CordisContextLike, config: DshWordMaskPluginConfig = {}): void {
  const { configPath, ...overrides } = config ?? {};
  const engine = new MaskEngine({
    configPath: defaultDshConfigPath(configPath),
    defaultRestoreTools: DEFAULT_DSH_RESTORE_TOOLS,
    overrides,
  });

  const sanitizedRequests = new WeakSet<object>();

  // 1. 用户输入进入 session 与模型前打码。
  ctx.on(
    "agent/pre-step",
    async (_payload: PreStepPayload, next: () => Promise<PreStepDecision>): Promise<PreStepDecision> => {
      const decision = await next();
      if (!engine.canMaskInput() || !decision || decision.kind !== "enter") {
        return decision;
      }
      if (!Array.isArray(decision.messages)) {
        return decision;
      }
      const res = maskMessagesList(engine, decision.messages);
      if (!res.changed) return decision;
      return { ...decision, messages: res.messages };
    }
  );

  // 2. 系统提示词、动态上下文与模板变量在装配完成后打码（保留 section.name / order / complete 等元数据）。
  ctx.on(
    "system-prompt/assemble",
    async (
      _assembly: PromptAssembly,
      _context: AssembleContext,
      next: () => Promise<PromptAssembly>
    ): Promise<PromptAssembly> => {
      const assembled = await next();
      if (!engine.canMaskSystemPrompt() || !assembled || typeof assembled !== "object") {
        return assembled;
      }
      return maskPromptAssembly(engine, assembled);
    }
  );

  // 3. 白名单本地工具执行前，仅在参数包含本会话占位符时还原真实值并调用底层 tool definition。
  //    不含占位符、未命中白名单、或未开启还原开关时，原样透传给 next()。
  ctx.on(
    "tools/execute",
    async (
      exec: ToolDispatchExecution,
      next: () => Promise<ToolExecutionResult>
    ): Promise<ToolExecutionResult> => {
      if (!engine.canRestoreTool(exec.name)) {
        return next();
      }
      if (exec.arguments === undefined || exec.arguments === null || !containsMaskToken(exec.arguments)) {
        return next();
      }
      if (!exec.definition || typeof exec.definition.execute !== "function") {
        return next();
      }

      const restoredArgs = engine.transformDeep(exec.arguments, "restore");
      if (safeEquals(restoredArgs, exec.arguments)) {
        return next();
      }

      if (exec.signal?.aborted) {
        return {
          isError: true,
          error: { message: "Tool execution aborted", code: "ABORT_ERR" },
          content: [{ type: "text", text: "Tool execution aborted" }],
        };
      }

      try {
        const value = await exec.definition.execute(restoredArgs, exec);
        const rendered =
          typeof exec.definition.output?.render === "function"
            ? exec.definition.output.render(restoredArgs, value)
            : undefined;
        return {
          isError: false,
          value,
          content: normalizeRenderedContent(rendered, value),
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const aborted = isAbortError(err, exec.signal);
        return {
          isError: true,
          error: aborted ? { message, code: "ABORT_ERR" } : { message },
          content: [{ type: "text", text: message }],
        };
      }
    }
  );

  // 4. 工具执行结果回到模型前打码，严格保持 PostToolDecision 中 content 与 value 的互斥约定。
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

  // 5. 最后一道闸门：LLM 流式请求发出前扫描整个 GenerateOptions（使用普通函数以保留 this 绑定）。
  ctx.on(
    "llm/stream",
    function (
      this: LlmRuntimeLike | undefined,
      options: GenerateOptions,
      next: () => AsyncIterable<StreamChunk>
    ): AsyncIterable<StreamChunk> {
      if (
        !engine.canMaskPayload() ||
        !options ||
        typeof options !== "object" ||
        sanitizedRequests.has(options)
      ) {
        return next();
      }

      const { changed, masked } = maskGenerateOptions(engine, options);
      if (!changed) {
        return next();
      }

      const mode = engine.getLlmGuardMode();
      if (mode === "warn") {
        const msg = "[dsh-word-mask] llm/stream 检测到未打码敏感信息（warn 模式放行）";
        if (ctx.logger?.warn) ctx.logger.warn(msg);
        else console.warn(msg);
        return next();
      }

      if (mode === "block") {
        return createErrorStream(
          "[dsh-word-mask] 检测到未打码敏感信息，已拦截发往模型的请求"
        );
      }

      const runtime: LlmRuntimeLike | null =
        this && typeof this.stream === "function"
          ? this
          : ctx.llm && typeof ctx.llm.stream === "function"
            ? ctx.llm
            : null;

      if (runtime) {
        sanitizedRequests.add(masked);
        return runtime.stream(masked);
      }

      const warnMsg =
        "[dsh-word-mask] llm/stream 检测到未打码敏感信息但宿主未提供可重调度 runtime.stream，已阻断请求防止明文泄露";
      if (ctx.logger?.warn) ctx.logger.warn(warnMsg);
      else console.warn(warnMsg);
      return createErrorStream(warnMsg);
    }
  );

  // 6. 注册 /word-mask 斜杠命令。
  if (ctx.commands && typeof ctx.commands.register === "function") {
    ctx.commands.register({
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
