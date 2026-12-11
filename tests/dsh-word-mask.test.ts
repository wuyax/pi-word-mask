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
  PreStepDecision,
  PromptAssembly,
  StreamChunk,
  ToolDispatchExecution,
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
        return {
          async *[Symbol.asyncIterator](): AsyncIterator<StreamChunk> {
            yield { type: "block-start", index: 0, blockType: "text" };
            yield { type: "finish", reason: { kind: "stop" } };
          },
        };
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
    warnings,
    llmSentOptions,
    llmRuntime,
    emitPreStep(messages: any[]) {
      return runWaterfall(
        "agent/pre-step",
        [{ messages, turn: 1, step: 1, signal: new AbortController().signal }],
        (payload: { messages: any[] }): PreStepDecision => ({
          kind: "enter",
          messages: payload.messages,
        })
      ) as Promise<PreStepDecision>;
    },
    emitSystemPromptAssemble(assembly: PromptAssembly) {
      return runWaterfall(
        "system-prompt/assemble",
        [assembly, {}],
        (a: PromptAssembly) => a
      ) as Promise<PromptAssembly>;
    },
    emitToolsExecute(exec: ToolDispatchExecution, fallback: () => Promise<ToolExecutionResult>) {
      return runWaterfall("tools/execute", [exec], fallback) as Promise<ToolExecutionResult>;
    },
    emitPostExecute(
      exec: ToolDispatchExecution,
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

test("DSH 全链路闭环：post-execute 打码、pre-step 复用占位符、tools/execute 冻结参数还原、非白名单不还原", async () => {
  const dsh = setupDshPlugin();

  // 1. tools/post-execute 对 read 工具输出打码
  const readExec: ToolDispatchExecution = {
    name: "read",
    arguments: deepFreeze({ path: "README.md" }),
    signal: new AbortController().signal,
  };
  const postDecision = await dsh.emitPostExecute(readExec, {
    isError: false,
    value: { content: "需用户输入密码" },
    content: [{ type: "text", text: "需用户输入密码" }],
  });
  assert.equal(postDecision.kind, "accept");
  assert.ok("content" in postDecision && postDecision.content);
  const maskedDocText = postDecision.content![0].text!;
  assert.match(maskedDocText, /^需用户输入\[MASK:[A-Za-z0-9_]+:\d+\]$/);
  const placeholder = maskedDocText.replace("需用户输入", "");

  // 2. agent/pre-step 对用户输入打码并复用同一占位符，同时保留 role 等结构字段
  const preStep = await dsh.emitPreStep([
    { role: "user", content: "请把「需用户输入密码」修改为「需要用户输入密码」" },
  ]);
  assert.equal(preStep.kind, "enter");
  if (preStep.kind === "enter") {
    assert.equal(preStep.messages[0].role, "user");
    assert.equal(
      preStep.messages[0].content,
      `请把「需用户输入${placeholder}」修改为「需要用户输入${placeholder}」`
    );
  }

  // 3. tools/execute 对深度冻结的 edit 参数还原真实值后再执行 definition.execute
  let executedArgs: Record<string, unknown> | undefined;
  let nextCalled = false;
  const frozenEditArgs = deepFreeze({
    path: "README.md",
    oldText: `需用户输入${placeholder}`,
    newText: `需要用户输入${placeholder}`,
  });
  const editRes = await dsh.emitToolsExecute(
    {
      name: "edit",
      arguments: frozenEditArgs,
      signal: new AbortController().signal,
      definition: {
        name: "edit",
        output: {
          render: (args, value) => [
            { type: "text", text: `edited ${args.path}: ${JSON.stringify(value)}` },
          ],
        },
        execute: async (args) => {
          executedArgs = args;
          return { ok: true };
        },
      },
    },
    async () => {
      nextCalled = true;
      return { isError: false, value: null, content: [] };
    }
  );
  assert.equal(nextCalled, false);
  assert.equal(editRes.isError, false);
  assert.deepEqual(executedArgs, {
    path: "README.md",
    oldText: "需用户输入密码",
    newText: "需要用户输入密码",
  });
  // 原冻结对象未被修改
  assert.equal(frozenEditArgs.oldText, `需用户输入${placeholder}`);

  // 4. 不含占位符的白名单工具直接透传 next()
  let plainNextCalled = false;
  await dsh.emitToolsExecute(
    {
      name: "read",
      arguments: deepFreeze({ path: "package.json" }),
      signal: new AbortController().signal,
      definition: {
        name: "read",
        execute: async () => {
          throw new Error("should not bypass next()");
        },
      },
    },
    async () => {
      plainNextCalled = true;
      return { isError: false, value: "ok", content: [{ type: "text", text: "ok" }] };
    }
  );
  assert.equal(plainNextCalled, true);

  // 5. 伪造/未知占位符的白名单工具透传 next()（不还原、不短接）
  let forgedArgsSeen: unknown;
  await dsh.emitToolsExecute(
    {
      name: "bash",
      arguments: deepFreeze({ command: "echo [MASK:forged:999]" }),
      signal: new AbortController().signal,
      definition: {
        name: "bash",
        execute: async () => {
          throw new Error("should not bypass next()");
        },
      },
    },
    async () => {
      forgedArgsSeen = "echo [MASK:forged:999]";
      return { isError: false, value: "ok", content: [{ type: "text", text: "ok" }] };
    }
  );
  assert.equal(forgedArgsSeen, "echo [MASK:forged:999]");

  // 6. 非白名单工具（如 mcp_fetch）不还原参数，原样透传 next()
  let mcpReceived: string | undefined;
  await dsh.emitToolsExecute(
    {
      name: "mcp_fetch",
      arguments: deepFreeze({ url: `https://example.com?q=${placeholder}` }),
      signal: new AbortController().signal,
      definition: {
        name: "mcp_fetch",
        execute: async () => {
          throw new Error("should not bypass next()");
        },
      },
    },
    async () => {
      mcpReceived = `https://example.com?q=${placeholder}`;
      return { isError: false, value: "ok", content: [{ type: "text", text: "ok" }] };
    }
  );
  assert.equal(mcpReceived, `https://example.com?q=${placeholder}`);
});

test("restoreToolArgs: false 时关闭参数还原，tools/execute 原样透传 next()", async () => {
  const dsh = setupDshPlugin({ restoreToolArgs: false });
  const preStep = await dsh.emitPreStep([{ role: "user", content: "密码" }]);
  assert.equal(preStep.kind, "enter");
  const placeholder = preStep.kind === "enter" ? String(preStep.messages[0].content) : "";

  let passedToNext = false;
  await dsh.emitToolsExecute(
    {
      name: "write",
      arguments: deepFreeze({ path: "a.txt", content: placeholder }),
      signal: new AbortController().signal,
      definition: {
        name: "write",
        execute: async () => {
          throw new Error("should not restore when restoreToolArgs=false");
        },
      },
    },
    async () => {
      passedToNext = true;
      return { isError: false, value: "ok", content: [{ type: "text", text: "ok" }] };
    }
  );
  assert.equal(passedToNext, true);
});

test("system-prompt/assemble 打码 sections/contexts/variables 并保留 section 元数据", async () => {
  const dsh = setupDshPlugin();
  const assembled = await dsh.emitSystemPromptAssemble({
    sections: [
      { name: "password_section", order: 10, complete: false, text: "系统密码: 12345678" },
      { name: "clean_section", order: 20, complete: true, text: "普通说明" },
    ],
    contexts: [
      "联系人 13800000000",
      { id: "ctx-1", role: "system", name: "secret_ctx", text: "dev@example.com" },
    ],
    variables: {
      dbUrl: "postgres://u:p@db.example.internal:5432/app",
      cwd: "/workspace",
    },
  });

  assert.equal(assembled.sections![0].name, "password_section");
  assert.equal(assembled.sections![0].order, 10);
  assert.equal(assembled.sections![0].complete, false);
  assert.doesNotMatch(assembled.sections![0].text, /密码|12345678/);
  assert.equal(assembled.sections![1].text, "普通说明");

  assert.doesNotMatch(String(assembled.contexts![0]), /13800000000/);
  const ctxObj = assembled.contexts![1] as Record<string, unknown>;
  assert.equal(ctxObj.id, "ctx-1");
  assert.equal(ctxObj.name, "secret_ctx");
  assert.doesNotMatch(String(ctxObj.text), /dev@example\.com/);

  assert.doesNotMatch(assembled.variables!.dbUrl, /db\.example\.internal/);
  assert.equal(assembled.variables!.cwd, "/workspace");
});

test("tools/post-execute 正确处理 accept(value)、accept(content)、block(feedback) 与 additionalContexts", async () => {
  const dsh = setupDshPlugin();
  const exec: ToolDispatchExecution = {
    name: "bash",
    arguments: {},
    signal: new AbortController().signal,
  };
  const baseResult: ToolExecutionResult = {
    isError: false,
    value: { raw: "ok" },
    content: [{ type: "text", text: "ok" }],
  };

  // 1. accept(value) — 必须只返回 value，不能同时带 content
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

  // 2. accept(content) — 只返回 content，不带 value
  const contentDecision = await dsh.emitPostExecute(exec, baseResult, {
    kind: "accept",
    content: [{ type: "text", text: "输出包含 dev@example.com" }],
  });
  assert.equal(contentDecision.kind, "accept");
  assert.equal("value" in contentDecision ? contentDecision.value : undefined, undefined);
  assert.doesNotMatch((contentDecision as { content: any[] }).content[0].text, /dev@example\.com/);

  // 3. block(feedback)
  const blockDecision = await dsh.emitPostExecute(exec, baseResult, {
    kind: "block",
    feedback: [{ type: "text", text: "禁止输出密码字段" }],
  });
  assert.equal(blockDecision.kind, "block");
  if (blockDecision.kind === "block") {
    assert.doesNotMatch(blockDecision.feedback[0].text!, /密码/);
  }
});

test("tools/execute 异常与 signal 中止归一化为 ToolExecutionFailure", async () => {
  const dsh = setupDshPlugin();
  const preStep = await dsh.emitPreStep([{ role: "user", content: "密码" }]);
  const placeholder = preStep.kind === "enter" ? String(preStep.messages[0].content) : "";

  const errRes = await dsh.emitToolsExecute(
    {
      name: "bash",
      arguments: deepFreeze({ command: `echo ${placeholder}` }),
      signal: new AbortController().signal,
      definition: {
        name: "bash",
        execute: async () => {
          throw new Error("command failed");
        },
      },
    },
    async () => ({ isError: false, value: null, content: [] })
  );
  assert.equal(errRes.isError, true);
  if (errRes.isError) {
    assert.equal(errRes.error.message, "command failed");
    assert.equal(errRes.content[0].text, "command failed");
  }

  const controller = new AbortController();
  controller.abort();
  const abortRes = await dsh.emitToolsExecute(
    {
      name: "bash",
      arguments: deepFreeze({ command: `echo ${placeholder}` }),
      signal: controller.signal,
      definition: {
        name: "bash",
        execute: async () => "never",
      },
    },
    async () => ({ isError: false, value: null, content: [] })
  );
  assert.equal(abortRes.isError, true);
  if (abortRes.isError) {
    assert.equal(abortRes.error.code, "ABORT_ERR");
  }
});

test("llm/stream 最后一道闸门：mask 模式重调度且保留结构字段，block/warn 模式按策略执行", async () => {
  const signal = new AbortController().signal;

  // 1. mask 模式（默认）
  const dshMask = setupDshPlugin();
  const cleanChunks = await collectChunks(
    dshMask.llmRuntime.stream({
      provider: "deepseek",
      model: "deepseek-chat",
      system: "hello",
      messages: [{ role: "user", content: "ordinary text" }],
      tools: [{ name: "check_password", description: "check health" }],
      signal,
    })
  );
  assert.equal(cleanChunks[cleanChunks.length - 1].reason?.kind, "stop");
  assert.equal(dshMask.llmSentOptions.length, 1);
  assert.equal(dshMask.llmSentOptions[0].system, "hello");

  const dirtyChunks = await collectChunks(
    dshMask.llmRuntime.stream(
      deepFreeze({
        provider: "deepseek",
        model: "deepseek-chat",
        system: "包含密码的提示词",
        messages: [
          {
            role: "user",
            id: "msg-1",
            content: [{ type: "text", text: "token=ghp_" + "Z".repeat(36) }],
          },
        ],
        tools: [{ name: "check_password", description: "检查密码强度" }],
        signal,
      })
    )
  );
  assert.equal(dirtyChunks[dirtyChunks.length - 1].reason?.kind, "stop");
  assert.equal(dshMask.llmSentOptions.length, 2);
  const sent = dshMask.llmSentOptions[1];
  assert.equal(sent.provider, "deepseek");
  assert.equal(sent.model, "deepseek-chat");
  assert.equal(sent.signal, signal);
  assert.equal(sent.tools![0].name, "check_password");
  assert.doesNotMatch(sent.tools![0].description!, /密码/);
  assert.doesNotMatch(sent.system!, /密码/);
  assert.equal((sent.messages[0] as any).role, "user");
  assert.equal((sent.messages[0] as any).id, "msg-1");
  assert.doesNotMatch(JSON.stringify(sent.messages[0]), /ghp_/);

  // 2. block 模式
  const dshBlock = setupDshPlugin({ llmGuardMode: "block" });
  const blockedChunks = await collectChunks(
    dshBlock.llmRuntime.stream({
      provider: "deepseek",
      model: "deepseek-chat",
      messages: [{ role: "user", content: "密码泄露" }],
    })
  );
  assert.equal(dshBlock.llmSentOptions.length, 0);
  assert.equal(blockedChunks[0].type, "finish");
  assert.equal(blockedChunks[0].reason?.kind, "error");

  // 3. warn 模式
  const dshWarn = setupDshPlugin({ llmGuardMode: "warn" });
  const warnChunks = await collectChunks(
    dshWarn.llmRuntime.stream({
      provider: "deepseek",
      model: "deepseek-chat",
      messages: [{ role: "user", content: "密码泄露" }],
    })
  );
  assert.equal(warnChunks[warnChunks.length - 1].reason?.kind, "stop");
  assert.equal(dshWarn.warnings.length, 1);
  assert.equal(dshWarn.llmSentOptions.length, 1);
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

test("llm/stream 在 mask 模式下若宿主未提供 runtime.stream，则 fail-closed 阻断请求", async () => {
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
      return {
        async *[Symbol.asyncIterator]() {
          yield { type: "finish", reason: { kind: "stop" } };
        },
      };
    }
  );
  const chunks = await collectChunks(stream);
  assert.equal(nextCalled, false);
  assert.equal(chunks[0].type, "finish");
  assert.equal(chunks[0].reason?.kind, "error");
  assert.equal(warnings.length, 1);
});
