import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, test } from "node:test";
import { apply, defaultDshConfigPath, name as pluginName } from "../packages/dsh-word-mask/src/index.ts";
import type {
  CommandRegistration,
  CordisContextLike,
  DshWordMaskPluginConfig,
  GenerateOptions,
  LlmRuntimeLike,
  PostToolDecision,
  StreamChunk,
  ToolExecution,
  ToolExecutionResult,
} from "../packages/dsh-word-mask/src/types.ts";

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-word-mask-test-"));

after(() => {
  fs.rmSync(tempDir, { recursive: true, force: true });
});

function deepFreeze<T>(obj: T): T {
  if (!obj || typeof obj !== "object") return obj;
  Object.freeze(obj);
  for (const val of Object.values(obj as Record<string, unknown>)) {
    deepFreeze(val);
  }
  return obj;
}

function asyncIterableOf(chunks: readonly StreamChunk[]): AsyncIterable<StreamChunk> {
  return {
    async *[Symbol.asyncIterator]() {
      for (const chunk of chunks) yield chunk;
    },
  };
}

function defaultResponse(): AsyncIterable<StreamChunk> {
  return asyncIterableOf([
    { type: "block-start", index: 0, blockType: "text" },
    { type: "finish", reason: { kind: "stop" } },
  ]);
}

function setupDshPlugin(
  pluginConfig: DshWordMaskPluginConfig = {},
  fileConfig: Record<string, unknown> = {},
  options: { withLlm?: boolean } = {}
) {
  const prevEnv = process.env.DSH_WORD_MASK_CONFIG;
  const configPath = path.join(tempDir, `dsh-cfg-${Math.random().toString(36).slice(2)}.json`);
  fs.writeFileSync(configPath, JSON.stringify(fileConfig), "utf-8");

  if (!pluginConfig.configPath) {
    process.env.DSH_WORD_MASK_CONFIG = configPath;
  }

  const listeners = new Map<string, Array<(...args: any[]) => any>>();
  const commands = new Map<string, CommandRegistration>();
  const warnings: string[] = [];
  const llmSentOptions: GenerateOptions[] = [];
  let responseFactory: () => AsyncIterable<StreamChunk> = defaultResponse;

  const runWaterfall = (event: string, args: unknown[], terminal: (...a: any[]) => any) => {
    const list = listeners.get(event) ?? [];
    const dispatch = (index: number): any => {
      if (index >= list.length) {
        return terminal(...args);
      }
      return list[index].apply(llmRuntime, [...args, () => dispatch(index + 1)]);
    };
    return dispatch(0);
  };

  const llmRuntime: LlmRuntimeLike = {
    stream(opts: GenerateOptions) {
      return runWaterfall("llm/stream", [opts], (finalOpts: GenerateOptions) => {
        llmSentOptions.push(finalOpts);
        return responseFactory();
      });
    },
  };

  const ctx: CordisContextLike = {
    on(event, listener) {
      const list = listeners.get(event) ?? [];
      list.push(listener);
      listeners.set(event, list);
    },
    commands: {
      register(def) {
        commands.set(def.name, def);
      },
    },
    ...(options.withLlm === false ? {} : { llm: llmRuntime }),
    logger: {
      warn(msg: unknown) {
        warnings.push(String(msg));
      },
    },
  };

  try {
    apply(ctx, pluginConfig);
  } finally {
    if (prevEnv === undefined) {
      delete process.env.DSH_WORD_MASK_CONFIG;
    } else {
      process.env.DSH_WORD_MASK_CONFIG = prevEnv;
    }
  }

  return {
    configPath,
    commands,
    listeners,
    warnings,
    llmSentOptions,
    llmRuntime,
    setResponse(factory: () => AsyncIterable<StreamChunk>) {
      responseFactory = factory;
    },
    emitPostExecute(
      exec: ToolExecution,
      result: ToolExecutionResult,
      terminalDecision: PostToolDecision = { kind: "accept" }
    ) {
      return runWaterfall(
        "tools/post-execute",
        [exec, result],
        async () => terminalDecision
      ) as Promise<PostToolDecision>;
    },
  };
}

async function collectChunks(stream: AsyncIterable<StreamChunk>): Promise<StreamChunk[]> {
  const out: StreamChunk[] = [];
  for await (const chunk of stream) {
    out.push(chunk);
  }
  return out;
}

function makeDirtyOptions() {
  return deepFreeze({
    provider: "deepseek",
    model: "deepseek-chat",
    sessionId: "session-1",
    system: "system 密码",
    messages: [
      { role: "user", id: "msg-1", content: "用户密码" },
      {
        role: "assistant",
        id: "msg-2",
        content: [
          {
            type: "tool-call",
            id: "call-1",
            name: "edit",
            arguments: JSON.stringify({ oldText: "密码" }),
          },
        ],
      },
    ],
    tools: [
      {
        name: "check_password",
        description: "检查密码",
        parameters: {
          type: "object",
          properties: {
            password: {
              type: "string",
              description: "密码",
              default: "密码",
            },
          },
        },
      },
    ],
    toolHistory: {
      tools: [
        {
          name: "check_password",
          description: "密码",
          parameters: { type: "object" },
        },
      ],
      updates: [
        {
          messageId: "msg-1",
          additions: [
            {
              name: "check_password",
              description: "密码",
              parameters: { type: "object" },
            },
          ],
        },
      ],
    },
    stop: ["密码"],
    signal: new AbortController().signal,
  });
}

function extractMaskToken(text: string): string {
  const match = text.match(/\[MASK:[^\]]+\]/);
  assert.ok(match, `expected a mask token in: ${text}`);
  return match![0];
}

test("Cordis 可选 service 访问：ctx 没有 commands/llm 属性也不会在 apply 时抛错", () => {
  const ctx = {
    on() {},
    get(name: string) {
      if (name === "commands") return { register() {} };
      if (name === "logger") return { warn() {} };
      return undefined;
    },
  };
  assert.doesNotThrow(() =>
    apply(ctx as unknown as CordisContextLike, {
      configPath: path.join(tempDir, "get-only-config.json"),
    })
  );
});

test("插件元信息与默认配置路径优先级正确", () => {
  assert.equal(pluginName, "dsh-word-mask");

  const prev = process.env.DSH_WORD_MASK_CONFIG;
  try {
    delete process.env.DSH_WORD_MASK_CONFIG;
    assert.equal(
      defaultDshConfigPath(),
      path.join(os.homedir(), ".dsh", "word-mask.json")
    );
    assert.equal(
      defaultDshConfigPath("/tmp/custom-dsh-mask.json"),
      path.resolve("/tmp/custom-dsh-mask.json")
    );
    process.env.DSH_WORD_MASK_CONFIG = "/tmp/env-dsh-mask.json";
    assert.equal(
      defaultDshConfigPath("/tmp/custom-dsh-mask.json"),
      path.resolve("/tmp/env-dsh-mask.json")
    );
  } finally {
    if (prev === undefined) delete process.env.DSH_WORD_MASK_CONFIG;
    else process.env.DSH_WORD_MASK_CONFIG = prev;
  }
});

test("provider-only：插件只注册 llm/stream 与 tools/post-execute，不再改写用户输入或系统提示词", () => {
  const dsh = setupDshPlugin();
  assert.ok(dsh.listeners.has("llm/stream"));
  assert.ok(dsh.listeners.has("tools/post-execute"));
  assert.equal(dsh.listeners.has("agent/pre-step"), false);
  assert.equal(dsh.listeners.has("system-prompt/assemble"), false);
  assert.equal(dsh.listeners.has("tools/execute"), false);
});

test("llm/stream 打码 system、messages、tools、toolHistory、stop 并保留结构字段", async () => {
  const dsh = setupDshPlugin();
  const options = makeDirtyOptions();

  const chunks = await collectChunks(dsh.llmRuntime.stream(options));
  assert.equal(chunks[chunks.length - 1].reason?.kind, "stop");

  const sent = dsh.llmSentOptions[0];
  assert.ok(sent);
  assert.notEqual(sent as unknown, options);
  assert.equal(sent.provider, "deepseek");
  assert.equal(sent.model, "deepseek-chat");
  assert.equal(sent.sessionId, "session-1");
  assert.equal(sent.signal, options.signal);

  assert.doesNotMatch(sent.system!, /密码/);

  const firstMessage = sent.messages[0] as { role: string; id: string; content: string };
  assert.equal(firstMessage.role, "user");
  assert.equal(firstMessage.id, "msg-1");
  assert.doesNotMatch(firstMessage.content, /密码/);

  const secondMessage = sent.messages[1] as {
    role: string;
    id: string;
    content: Array<{ type: string; name: string; arguments: string }>;
  };
  assert.equal(secondMessage.role, "assistant");
  assert.equal(secondMessage.id, "msg-2");
  assert.equal(secondMessage.content[0].type, "tool-call");
  assert.equal(secondMessage.content[0].name, "edit");
  assert.doesNotMatch(secondMessage.content[0].arguments, /密码/);

  assert.equal(sent.tools![0].name, "check_password");
  assert.doesNotMatch(sent.tools![0].description!, /密码/);
  assert.doesNotMatch(JSON.stringify(sent.tools![0].parameters), /密码/);

  assert.doesNotMatch(JSON.stringify(sent.toolHistory), /密码/);
  assert.doesNotMatch(JSON.stringify(sent.stop), /密码/);

  // 原始 deepFreeze 对象不能被修改
  assert.equal(options.system, "system 密码");
  assert.match(JSON.stringify(options.messages), /密码/);
});

test("warn 模式也不再放行明文，只是额外记录警告", async () => {
  const dsh = setupDshPlugin({ llmGuardMode: "warn" });
  await collectChunks(dsh.llmRuntime.stream(makeDirtyOptions()));

  assert.equal(dsh.llmSentOptions.length, 1);
  assert.doesNotMatch(JSON.stringify(dsh.llmSentOptions[0]), /密码/);
  assert.equal(dsh.warnings.length, 1);
  assert.match(dsh.warnings[0], /warn/);
});

test("block 模式返回带 failure 的合法 finish chunk 且不调用 provider", async () => {
  const dsh = setupDshPlugin({ llmGuardMode: "block" });
  const chunks = await collectChunks(dsh.llmRuntime.stream(makeDirtyOptions()));

  assert.equal(dsh.llmSentOptions.length, 0);
  assert.equal(chunks[0].type, "finish");
  assert.equal(chunks[0].reason?.kind, "error");
  assert.equal(chunks[0].reason?.failure?.code, "WORD_MASK_BLOCKED");
  assert.ok(chunks[0].reason?.failure?.message);
});

test("mask.payload=false 仍会强制走 llm/stream 闸门，避免配置失误外泄", async () => {
  const dsh = setupDshPlugin({ mask: { payload: false } });
  await collectChunks(dsh.llmRuntime.stream(makeDirtyOptions()));

  assert.equal(dsh.llmSentOptions.length, 1);
  assert.doesNotMatch(JSON.stringify(dsh.llmSentOptions[0]), /密码/);
});

test("llm/stream 在白名单工具的 tool-call 参数中还原占位符", async () => {
  const dsh = setupDshPlugin();
  const cmd = dsh.commands.get("word-mask");
  assert.ok(cmd);
  const testResult = await cmd!.handler({ rawInput: "test 密码" });
  const token = extractMaskToken(testResult.text ?? "");

  dsh.setResponse(() =>
    asyncIterableOf([
      { type: "block-start", index: 0, blockType: "tool-call" },
      {
        type: "block-end",
        index: 0,
        block: {
          type: "tool-call",
          id: "call-1",
          name: "edit",
          arguments: JSON.stringify({ oldText: `before-${token}-after` }),
        },
      },
      { type: "finish", reason: { kind: "stop" } },
    ])
  );

  // 用一条脏请求走“重新调度 + 外层包装响应流”的主路径
  const chunks = await collectChunks(
    dsh.llmRuntime.stream({
      provider: "deepseek",
      model: "deepseek-chat",
      system: "系统密码",
      messages: [{ role: "user", content: "ordinary text" }],
    })
  );

  assert.doesNotMatch(String(dsh.llmSentOptions[0].system), /密码/);
  const blockEnd = chunks.find((chunk) => chunk.type === "block-end");
  assert.ok(blockEnd?.block);
  const args = JSON.parse(String(blockEnd!.block!.arguments)) as { oldText: string };
  assert.equal(args.oldText, "before-密码-after");
});

test("不在白名单或关闭 restoreToolArgs 时，tool-call 参数保持占位符", async () => {
  const dsh = setupDshPlugin();
  const cmd = dsh.commands.get("word-mask");
  const testResult = await cmd!.handler({ rawInput: "test 密码" });
  const token = extractMaskToken(testResult.text ?? "");

  dsh.setResponse(() =>
    asyncIterableOf([
      {
        type: "block-end",
        index: 0,
        block: {
          type: "tool-call",
          id: "call-1",
          name: "mcp_fetch",
          arguments: JSON.stringify({ url: `https://example.com?q=${token}` }),
        },
      },
      { type: "finish", reason: { kind: "stop" } },
    ])
  );

  const chunks = await collectChunks(
    dsh.llmRuntime.stream({
      provider: "deepseek",
      model: "deepseek-chat",
      messages: [{ role: "user", content: "ordinary text" }],
    })
  );
  const blockEnd = chunks.find((chunk) => chunk.type === "block-end");
  assert.match(String(blockEnd!.block!.arguments), /\[MASK:/);

  const disabledRestore = setupDshPlugin({ restoreToolArgs: false });
  const disabledCmd = disabledRestore.commands.get("word-mask");
  const disabledTest = await disabledCmd!.handler({ rawInput: "test 密码" });
  const disabledToken = extractMaskToken(disabledTest.text ?? "");
  disabledRestore.setResponse(() =>
    asyncIterableOf([
      {
        type: "block-end",
        index: 0,
        block: {
          type: "tool-call",
          id: "call-1",
          name: "edit",
          arguments: JSON.stringify({ oldText: disabledToken }),
        },
      },
      { type: "finish", reason: { kind: "stop" } },
    ])
  );
  const disabledChunks = await collectChunks(
    disabledRestore.llmRuntime.stream({
      provider: "deepseek",
      model: "deepseek-chat",
      messages: [{ role: "user", content: "ordinary text" }],
    })
  );
  const disabledBlockEnd = disabledChunks.find((chunk) => chunk.type === "block-end");
  assert.match(String(disabledBlockEnd!.block!.arguments), /\[MASK:/);
});

test("tools/post-execute 仍会对工具输出打码，严守 PostToolDecision 互斥约束", async () => {
  const dsh = setupDshPlugin();
  const exec: ToolExecution = {
    name: "bash",
    arguments: {},
    signal: new AbortController().signal,
  };
  const baseResult: ToolExecutionResult = {
    isError: false,
    value: { raw: "ok" },
    content: [{ type: "text", text: "ok" }],
  };

  const valueDecision = await dsh.emitPostExecute(exec, baseResult, {
    kind: "accept",
    value: { secret: "mySecretValue", token: "ghp_" + "A".repeat(36) },
    additionalContexts: [{ role: "user", content: "附带密码说明" }],
  });
  assert.equal(valueDecision.kind, "accept");
  assert.equal("content" in valueDecision ? valueDecision.content : undefined, undefined);
  const valObj = (valueDecision as { value: Record<string, string> }).value;
  assert.doesNotMatch(valObj.secret, /mySecretValue/);
  assert.doesNotMatch(valObj.token, /ghp_/);
  assert.doesNotMatch(String(valueDecision.additionalContexts![0].content), /密码/);

  const contentDecision = await dsh.emitPostExecute(exec, baseResult, {
    kind: "accept",
    content: [{ type: "text", text: "输出包含 dev@example.com" }],
  });
  assert.equal(contentDecision.kind, "accept");
  assert.equal("value" in contentDecision ? contentDecision.value : undefined, undefined);
  assert.doesNotMatch((contentDecision as { content: any[] }).content[0].text, /dev@example\.com/);

  const blockDecision = await dsh.emitPostExecute(exec, baseResult, {
    kind: "block",
    feedback: [{ type: "text", text: "禁止输出密码字段" }],
  });
  assert.equal(blockDecision.kind, "block");
  if (blockDecision.kind === "block") {
    assert.doesNotMatch(blockDecision.feedback[0].text!, /密码/);
  }
});

test("llm/stream 在 mask 模式下若宿主未提供 runtime.stream，则 fail-closed 且错误流合法", async () => {
  const listeners = new Map<string, Array<(...args: any[]) => any>>();
  const warnings: string[] = [];
  apply(
    {
      on(event, fn) {
        const list = listeners.get(event) ?? [];
        list.push(fn);
        listeners.set(event, list);
      },
      logger: {
        warn(msg: unknown) {
          warnings.push(String(msg));
        },
      },
    },
    { configPath: path.join(tempDir, "nonexistent-failclosed.json") }
  );

  let nextCalled = false;
  const stream = listeners.get("llm/stream")![0].call(
    undefined,
    {
      provider: "deepseek",
      model: "deepseek-chat",
      messages: [{ role: "user", content: "密码泄露" }],
    },
    () => {
      nextCalled = true;
      return defaultResponse();
    }
  );
  const chunks = await collectChunks(stream);
  assert.equal(nextCalled, false);
  assert.equal(warnings.length, 1);
  assert.equal(chunks[0].type, "finish");
  assert.equal(chunks[0].reason?.kind, "error");
  assert.equal(chunks[0].reason?.failure?.code, "WORD_MASK_BLOCKED");
});

test("dsh /word-mask 斜杠命令与 Cordis config 覆盖保留到 reload", async () => {
  const customFile = path.join(tempDir, "custom-dsh.json");
  fs.writeFileSync(
    customFile,
    JSON.stringify({ enabled: true, extraTerms: ["文件敏感词"] }),
    "utf-8"
  );

  const dsh = setupDshPlugin({
    configPath: customFile,
    extraTerms: ["Cordis覆盖词"],
  });

  const cmd = dsh.commands.get("word-mask");
  assert.ok(cmd);

  const statusRes = await cmd.handler({ rawInput: "status" });
  assert.equal(statusRes.kind, "success");
  assert.match(statusRes.text ?? "", /状态: 开启/);

  const testRes = await cmd.handler({ rawInput: "test 文件敏感词 与 Cordis覆盖词" });
  assert.equal(testRes.kind, "success");
  assert.doesNotMatch(testRes.text ?? "", /文件敏感词|Cordis覆盖词/);

  await cmd.handler({ rawInput: "reload" });
  const testAfterReload = await cmd.handler({ rawInput: "test Cordis覆盖词" });
  assert.doesNotMatch(testAfterReload.text ?? "", /Cordis覆盖词/);
});
