import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { MaskEngine } from "./engine.ts";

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

function truncate(value: string, max = 400): string {
  return value.length > max ? `${value.slice(0, max)}…（已截断）` : value;
}

/**
 * 序列化比较的容错版本：BigInt / 循环引用等 JSON.stringify 会抛错。
 * 任一序列化失败时视为“有变化”，避免异常中断 hook 链。
 */
function safeSerialize(value: unknown): string | null {
  try {
    return JSON.stringify(value);
  } catch {
    return null;
  }
}

function safeEquals(a: unknown, b: unknown): boolean {
  const sa = safeSerialize(a);
  if (sa === null) return false;
  return sa === safeSerialize(b);
}

export default function wordMaskExtension(pi: ExtensionAPI): void {
  const engine = new MaskEngine();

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
    description: "文字打码：/word-mask [status|on|off|reload|rules|test <文本>]",
    handler: async (args, ctx) => {
      const raw = (args ?? "").trim();
      const [command, ...rest] = raw.split(/\s+/);
      const sub = (command ?? "").toLowerCase();

      if (sub === "on") {
        engine.setEnabled(true);
        ctx.ui.notify("word-mask 已开启", "info");
        return;
      }
      if (sub === "off") {
        engine.setEnabled(false);
        ctx.ui.notify("word-mask 已关闭（本次会话）", "warning");
        return;
      }
      if (sub === "reload") {
        engine.reload();
        ctx.ui.notify("word-mask 配置已重新加载", "info");
        return;
      }
      if (sub === "res" + "et") {
        engine.resetVault();
        ctx.ui.notify("word-mask 占位符保管库已清空", "warning");
        return;
      }
      if (sub === "rules") {
        const rules = engine.listRules();
        const lines = rules.map(
          (rule) => `${rule.enabled ? "✓" : "✗"} ${rule.id} (${rule.tag}) ${rule.label}`
        );
        ctx.ui.notify(truncate(lines.join("\n"), 3000), "info");
        return;
      }
      if (sub === "test") {
        const sample = rest.join(" ");
        if (!sample) {
          ctx.ui.notify("用法: /word-mask test <待打码文本>", "warning");
          return;
        }
        ctx.ui.notify(engine.mask(sample), "info");
        return;
      }

      const stats = engine.getStats();
      ctx.ui.notify(
        [
          `状态: ${stats.enabled ? "开启" : "关闭"}`,
          `生效规则: ${stats.rules} / 字面词: ${stats.terms}`,
          `占位符数量: ${stats.vaultSize}`,
          `配置文件: ${stats.configPath}${stats.configExists ? "" : "（不存在，使用内置默认）"}`,
          "用法: /word-mask [status|on|off|reload|rules|test <文本>]",
        ].join("\n"),
        "info"
      );
    },
  });
}
