import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  DEFAULT_PI_RESTORE_TOOLS,
  MaskEngine,
  defaultConfigPath,
  executeWordMaskCommand,
  safeEquals,
} from "../../core/src/index.ts";

/**
 * pi-agent 文字打码扩展。
 *
 * 数据流：
 *   用户输入 --mask--> 模型上下文（占位符）
 *   工具参数 --restore--> 本地工具（真实值，仅白名单工具）
 *   工具结果 --mask--> 模型上下文（占位符）
 *   系统提示词 / 历史消息 --mask--> 模型上下文（兜底）
 *   HTTP payload --mask--> provider（最后一道闸门）
 */
export default function wordMaskExtension(pi: ExtensionAPI): void {
  const engine = new MaskEngine({
    configPath: defaultConfigPath(),
    defaultRestoreTools: DEFAULT_PI_RESTORE_TOOLS,
  });

  // 用户输入进入模型前打码。input 事件的对象每轮重建，必须返回 transform。
  pi.on("input", async (event) => {
    if (!engine.canMaskInput()) return;
    const masked = engine.mask(event.text);
    if (masked !== event.text) {
      return { action: "transform" as const, text: masked };
    }
  });

  // 系统提示词可能来自 AGENTS.md / 项目配置，同样兜底打码。
  pi.on("before_agent_start", async (event) => {
    if (!engine.canMaskSystemPrompt()) return;
    const masked = engine.mask(event.systemPrompt);
    if (masked !== event.systemPrompt) {
      return { systemPrompt: masked };
    }
  });

  // 白名单本地工具执行前还原真实值，避免打码占位符破坏命令/文件内容。
  // tool_call 的 event.input 支持原地修改。
  pi.on("tool_call", async (event) => {
    if (!engine.canRestoreTool(event.toolName)) return;
    const input = event.input as Record<string, unknown>;
    if (!input || typeof input !== "object") return;
    const restored = engine.transformDeep(input, "restore");
    for (const [key, value] of Object.entries(restored)) {
      input[key] = value;
    }
  });

  // 工具输出回到模型前打码；structuredContent / details 也要处理。
  pi.on("tool_result", async (event) => {
    if (!engine.canMaskToolResults()) return;
    const patch: Record<string, unknown> = {};
    const maskedContent = engine.transformDeep(event.content, "mask");
    if (!safeEquals(maskedContent, event.content)) {
      patch.content = maskedContent;
    }
    if (event.structuredContent !== undefined) {
      const maskedStructured = engine.transformDeep(event.structuredContent, "mask");
      if (!safeEquals(maskedStructured, event.structuredContent)) {
        patch.structuredContent = maskedStructured;
      }
    }
    if (event.details !== undefined) {
      const maskedDetails = engine.transformDeep(event.details, "mask");
      if (!safeEquals(maskedDetails, event.details)) {
        patch.details = maskedDetails;
      }
    }
    return Object.keys(patch).length > 0 ? patch : undefined;
  });

  // 每轮 LLM 调用前的最后一道防线：历史消息里可能仍有遗留敏感值。
  const maskMessages = async (event: { messages: unknown[] }) => {
    if (!engine.canMaskContext()) return;
    const masked = engine.transformDeep(event.messages, "mask");
    if (!safeEquals(masked, event.messages)) {
      return { messages: masked };
    }
  };
  pi.on("context", maskMessages);
  pi.on("context_with_system", maskMessages);

  // 最后一道闸门：无论前面的入口是否遗漏，HTTP 请求发出前再扫一遍完整 payload。
  // pi 会把 handler 的返回值作为真正发送的 payload。
  pi.on("before_provider_request", async (event) => {
    if (!engine.canMaskPayload()) return;
    const masked = engine.transformDeep(event.payload, "mask");
    if (!safeEquals(masked, event.payload)) {
      return masked;
    }
  });

  pi.registerCommand("word-mask", {
    description: "文字打码：/word-mask [status|on|off|reload|reset|rules|test <文本>]",
    handler: async (args, ctx) => {
      const result = executeWordMaskCommand(engine, args ?? "");
      ctx.ui.notify(result.text, result.level);
    },
  });
}
