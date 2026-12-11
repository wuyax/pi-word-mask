import type { MaskEngine } from "./engine.ts";
import { truncate } from "./utils.ts";

export interface WordMaskCommandResult {
  level: "info" | "warning" | "error";
  text: string;
}

export function executeWordMaskCommand(
  engine: MaskEngine,
  rawArgs = ""
): WordMaskCommandResult {
  const raw = rawArgs.trim();
  const [command, ...rest] = raw.split(/\s+/);
  const sub = (command ?? "").toLowerCase();

  if (sub === "on") {
    engine.setEnabled(true);
    return { level: "info", text: "word-mask 已开启" };
  }
  if (sub === "off") {
    engine.setEnabled(false);
    return { level: "warning", text: "word-mask 已关闭（本次会话）" };
  }
  if (sub === "reload") {
    engine.reload();
    return { level: "info", text: "word-mask 配置已重新加载" };
  }
  if (sub === "reset") {
    engine.resetVault();
    return { level: "warning", text: "word-mask 占位符保管库已清空" };
  }
  if (sub === "rules") {
    const rules = engine.listRules();
    const lines = rules.map(
      (rule) => `${rule.enabled ? "✓" : "✗"} ${rule.id} (${rule.tag}) ${rule.label}`
    );
    return { level: "info", text: truncate(lines.join("\n"), 3000) };
  }
  if (sub === "test") {
    const sample = rest.join(" ");
    if (!sample) {
      return { level: "warning", text: "用法: /word-mask test <待打码文本>" };
    }
    return { level: "info", text: engine.mask(sample) };
  }

  const stats = engine.getStats();
  return {
    level: "info",
    text: [
      `状态: ${stats.enabled ? "开启" : "关闭"}`,
      `生效规则: ${stats.rules} / 字面词: ${stats.terms}`,
      `占位符数量: ${stats.vaultSize}`,
      `配置文件: ${stats.configPath}${stats.configExists ? "" : "（不存在，使用内置默认）"}`,
      "用法: /word-mask [status|on|off|reload|reset|rules|test <文本>]",
    ].join("\n"),
  };
}
