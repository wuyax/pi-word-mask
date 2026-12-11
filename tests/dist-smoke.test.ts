import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, test } from "node:test";

const rootDir = path.resolve(import.meta.dirname, "..");
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "word-mask-dist-smoke-"));

after(() => {
  fs.rmSync(tempDir, { recursive: true, force: true });
});

test("pi-word-mask 与 dsh-word-mask 编译产物 dist/index.js 自包含且可直接加载运行", async () => {
  const piPkgPath = path.join(rootDir, "packages", "pi-word-mask", "package.json");
  const dshPkgPath = path.join(rootDir, "packages", "dsh-word-mask", "package.json");
  const cordisPatchPath = path.join(rootDir, "packages", "dsh-word-mask", "cordis.patch.yml");

  const piPkg = JSON.parse(fs.readFileSync(piPkgPath, "utf-8"));
  const dshPkg = JSON.parse(fs.readFileSync(dshPkgPath, "utf-8"));
  assert.equal(piPkg.main, "./dist/index.js");
  assert.equal(dshPkg.main, "./dist/index.js");
  assert.equal(dshPkg.dsh?.bundle?.patch, "./cordis.patch.yml");
  assert.ok(fs.existsSync(cordisPatchPath));

  const piDistUrl = new URL("../packages/pi-word-mask/dist/index.js", import.meta.url).href;
  const dshDistUrl = new URL("../packages/dsh-word-mask/dist/index.js", import.meta.url).href;

  const piMod = await import(piDistUrl);
  assert.equal(typeof piMod.default, "function");

  const dshMod = await import(dshDistUrl);
  assert.equal(dshMod.name, "dsh-word-mask");
  assert.equal(typeof dshMod.apply, "function");

  // pi-word-mask dist 冒烟测试
  const piCfg = path.join(tempDir, "pi.json");
  fs.writeFileSync(piCfg, JSON.stringify({ enabled: true }), "utf-8");
  const prevPi = process.env.PI_WORD_MASK_CONFIG;
  process.env.PI_WORD_MASK_CONFIG = piCfg;
  const piHandlers = new Map<string, any>();
  try {
    piMod.default({
      on(event: string, fn: any) {
        piHandlers.set(event, fn);
      },
      registerCommand() {},
    });
  } finally {
    if (prevPi === undefined) delete process.env.PI_WORD_MASK_CONFIG;
    else process.env.PI_WORD_MASK_CONFIG = prevPi;
  }
  const piInputRes = await piHandlers.get("input")({ text: "我的密码" });
  assert.equal(piInputRes.action, "transform");
  assert.doesNotMatch(piInputRes.text, /密码/);

  // dsh-word-mask dist 冒烟测试：provider-only 闸门
  const dshCfg = path.join(tempDir, "dsh.json");
  fs.writeFileSync(dshCfg, JSON.stringify({ enabled: true }), "utf-8");
  const dshListeners = new Map<string, any>();
  const sent: any[] = [];
  const finishOnly = () => ({
    async *[Symbol.asyncIterator]() {
      yield { type: "finish", reason: { kind: "stop" } };
    },
  });
  const dshLlm = {
    stream(opts: any) {
      sent.push(opts);
      return finishOnly();
    },
  };
  dshMod.apply(
    {
      on(event: string, fn: any) {
        dshListeners.set(event, fn);
      },
      commands: {
        register() {},
      },
      llm: dshLlm,
      logger: { warn() {} },
    },
    { configPath: dshCfg }
  );
  assert.equal(dshListeners.has("agent/pre-step"), false);
  assert.equal(dshListeners.has("system-prompt/assemble"), false);
  assert.equal(dshListeners.has("tools/execute"), false);

  const dshStream = dshListeners.get("llm/stream").call(
    dshLlm,
    {
      provider: "deepseek",
      model: "deepseek-chat",
      messages: [{ role: "user", content: "我的密码" }],
    },
    finishOnly
  );
  for await (const _chunk of dshStream) {
    // drain
  }
  assert.equal(sent.length, 1);
  assert.doesNotMatch(JSON.stringify(sent[0]), /密码/);
});
