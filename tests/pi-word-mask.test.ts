import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, test } from "node:test";
import wordMaskExtension from "../packages/pi-word-mask/src/index.ts";
import rootWordMaskExtension from "../index.ts";

type Handler = (event: any, ctx?: any) => Promise<any>;

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-word-mask-ext-test-"));

after(() => {
  fs.rmSync(tempDir, { recursive: true, force: true });
});

function setupExtension(
  extFn: (pi: any) => void = wordMaskExtension,
  config: Record<string, unknown> = {}
) {
  const prevConfigPath = process.env.PI_WORD_MASK_CONFIG;
  const configPath = path.join(tempDir, `config-${Math.random().toString(36).slice(2)}.json`);
  fs.writeFileSync(configPath, JSON.stringify(config), "utf-8");
  process.env.PI_WORD_MASK_CONFIG = configPath;

  const handlers = new Map<string, Handler[]>();
  const commands = new Map<string, { handler: (args: string, ctx: any) => Promise<void> }>();

  const mockPi = {
    on(event: string, handler: Handler) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
    },
    registerCommand(name: string, def: any) {
      commands.set(name, def);
    },
  };

  try {
    extFn(mockPi as any);
  } finally {
    if (prevConfigPath === undefined) {
      delete process.env.PI_WORD_MASK_CONFIG;
    } else {
      process.env.PI_WORD_MASK_CONFIG = prevConfigPath;
    }
  }

  return {
    async emit(eventName: string, event: any) {
      const list = handlers.get(eventName) ?? [];
      assert.ok(list.length > 0, `expected handler for ${eventName}`);
      return await list[0](event);
    },
    commands,
  };
}

test("根入口 index.ts 与 packages/pi-word-mask 保持一致导出", () => {
  assert.equal(rootWordMaskExtension, wordMaskExtension);
});

test("文档读写闭环：tool_result 打码与 input 复用同一占位符，edit/write 写文件前正确还原", async () => {
  const ext = setupExtension();

  const toolResultPatch = await ext.emit("tool_result", {
    content: [{ type: "text", text: "需用户输入密码" }],
    structuredContent: { line: "需用户输入密码" },
    details: { raw: "需用户输入密码" },
  });
  assert.ok(toolResultPatch);
  const maskedDocText = toolResultPatch.content[0].text as string;
  assert.match(maskedDocText, /^需用户输入\[MASK:[A-Za-z0-9_]+:\d+\]$/);
  assert.equal(toolResultPatch.structuredContent.line, maskedDocText);
  assert.equal(toolResultPatch.details.raw, maskedDocText);

  const placeholder = maskedDocText.replace("需用户输入", "");

  const inputRes = await ext.emit("input", {
    text: "请把「需用户输入密码」修改为「需要用户输入密码」",
  });
  assert.equal(inputRes.action, "transform");
  assert.equal(
    inputRes.text,
    `请把「需用户输入${placeholder}」修改为「需要用户输入${placeholder}」`
  );

  const editInput = {
    path: "README.md",
    oldText: `需用户输入${placeholder}`,
    newText: `需要用户输入${placeholder}`,
  };
  await ext.emit("tool_call", { toolName: "edit", input: editInput });
  assert.equal(editInput.oldText, "需用户输入密码");
  assert.equal(editInput.newText, "需要用户输入密码");

  const writeInput = {
    path: "README.md",
    content: `# 说明\n需要用户输入${placeholder}\n`,
  };
  await ext.emit("tool_call", { toolName: "write", input: writeInput });
  assert.equal(writeInput.content, "# 说明\n需要用户输入密码\n");
});

test("context 与 before_provider_request 正常调用 safeEquals，兼容未改动及 BigInt 载荷", async () => {
  const ext = setupExtension();

  const ctxUnchanged = await ext.emit("context", {
    messages: [{ role: "user", content: "普通文本" }],
  });
  assert.equal(ctxUnchanged, undefined);

  const ctxMasked = await ext.emit("context", {
    messages: [{ role: "user", content: "请检查密码字段" }],
  });
  assert.ok(ctxMasked);
  assert.doesNotMatch(ctxMasked.messages[0].content, /密码/);

  const payloadUnchanged = await ext.emit("before_provider_request", {
    payload: { messages: [{ role: "user", content: "hello" }] },
  });
  assert.equal(payloadUnchanged, undefined);

  const payloadWithBigInt = await ext.emit("before_provider_request", {
    payload: { count: 42n, messages: [{ role: "user", content: "包含 token" }] },
  });
  assert.ok(payloadWithBigInt);
  assert.equal(payloadWithBigInt.count, 42n);
  assert.doesNotMatch(payloadWithBigInt.messages[0].content, /token/i);
});

test("/word-mask 命令通过 ctx.ui.notify 输出状态与测试结果", async () => {
  const ext = setupExtension();
  const cmd = ext.commands.get("word-mask");
  assert.ok(cmd);

  const notices: Array<{ text: string; level: string }> = [];
  const ctx = {
    ui: {
      notify(text: string, level: string) {
        notices.push({ text, level });
      },
    },
  };

  await cmd.handler("status", ctx);
  assert.match(notices[0].text, /状态: 开启/);
  assert.equal(notices[0].level, "info");

  await cmd.handler("test 用户密码", ctx);
  assert.doesNotMatch(notices[1].text, /密码/);
});
