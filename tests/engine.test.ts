import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, test } from "node:test";
import {
  DEFAULT_DSH_RESTORE_TOOLS,
  MaskEngine,
  containsMaskToken,
  executeWordMaskCommand,
} from "../packages/core/src/index.ts";

// 以下样例全部在运行时拼接生成合成占位值，不含任何真实凭据，避免触发静态扫描误报。
const SAMPLES = {
  anthropic: ["sk", "ant", "X".repeat(40)].join("-"),
  aws: ["AKIA", "X".repeat(16)].join(""),
  github: ["ghp", "Y".repeat(36)].join("_"),
  gitlab: ["glpat", "Z".repeat(32)].join("-"),
  slack: ["xoxb", "123456789012", "A".repeat(20)].join("-"),
  google: ["AIza", "B".repeat(35)].join(""),
  jwt: ["eyJfakeheaderXXXX", "eyJfakepayloadYYYY", "ZZZZfakeSignature"].join("."),
  bearer: "dGhpcy1pcy1qdXN0LWEtdGVzdA",
  envSecret: "C".repeat(40),
  password: "fakePasswordValue",
  conn: "postgres://fakeuser:fakepass@db.example.internal:5432/prod?token=faketokenvalue123",
  phone: "13800000000",
  idCard: "11010119900307000X",
  email: "dev@example.com",
  internalIp: "192.168.1.1",
};

const TOKENS = /\[MASK:(?:[A-Za-z0-9_]+:)?\d+\]/g;
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-word-mask-test-"));

function engineWith(config: Record<string, unknown> = {}): MaskEngine {
  const configPath = path.join(tempDir, `config-${Math.random().toString(36).slice(2)}.json`);
  fs.writeFileSync(configPath, JSON.stringify(config), "utf-8");
  return new MaskEngine(configPath);
}

after(() => {
  fs.rmSync(tempDir, { recursive: true, force: true });
});

test("打码常见 API Key / Token 格式", () => {
  const engine = engineWith();
  const sample = [
    SAMPLES.anthropic,
    SAMPLES.aws,
    SAMPLES.github,
    SAMPLES.gitlab,
    SAMPLES.slack,
    SAMPLES.google,
  ].join("\n");
  const masked = engine.mask(sample);
  assert.equal(masked.match(TOKENS)?.length, 6);
  assert.doesNotMatch(masked, /AKIA/);
  assert.equal(engine.restore(masked), sample);
});

test("打码私钥块与 JWT，保留其他文本", () => {
  const engine = engineWith();
  const key = [
    ["-----BEGIN", "RSA PRIVATE KEY-----"].join(" "),
    "MIIFAKEFAKEFAKEFAKEFAKE",
    ["-----END", "RSA PRIVATE KEY-----"].join(" "),
  ].join("\n");
  const masked = engine.mask(`key=${key}\ntoken=${SAMPLES.jwt}`);
  assert.equal(masked.match(TOKENS)?.length, 3);
  assert.doesNotMatch(masked, /MIIFAKEFAKEFAKEFAKEFAKE/);
  assert.equal(engine.restore(masked), `key=${key}\ntoken=${SAMPLES.jwt}`);
});

test("密码赋值时词和值都被打码，字段名不再明文出现", () => {
  const engine = engineWith();
  const original = `const password = "${SAMPLES.password}"; // 请修改密码`;
  const masked = engine.mask(original);
  assert.match(masked, /const \[MASK:(?:[A-Za-z0-9_]+:)?\d+\] = "\[MASK:(?:[A-Za-z0-9_]+:)?\d+\]"/);
  assert.doesNotMatch(masked, /password/i);
  assert.equal(engine.restore(masked), original);
});

test("中文语境、环境变量与 Bearer 头均被覆盖", () => {
  const engine = engineWith();
  const original = [
    `数据库密码：${SAMPLES.password}extra`,
    `AWS_SECRET_ACCESS_KEY=${SAMPLES.envSecret}`,
    `Authorization: Bearer ${SAMPLES.bearer}`,
  ].join("\n");
  const masked = engine.mask(original);
  assert.doesNotMatch(masked, /fakePasswordValueextra/);
  assert.doesNotMatch(masked, new RegExp(SAMPLES.envSecret));
  assert.match(masked, /Bearer \[MASK:(?:[A-Za-z0-9_]+:)?\d+\]/);
  assert.equal(engine.restore(masked), original);
});

test("连接串与 URL 查询参数中的秘密被覆盖", () => {
  const engine = engineWith();
  const masked = engine.mask(SAMPLES.conn);
  assert.doesNotMatch(masked, /fakepass/);
  assert.doesNotMatch(masked, /faketokenvalue123/);
  assert.equal(engine.restore(masked), SAMPLES.conn);
});

test("手机号、身份证号、邮箱与内网 IP 被覆盖", () => {
  const engine = engineWith();
  const original = `联系人 ${SAMPLES.phone}，身份证 ${SAMPLES.idCard}，邮箱 ${SAMPLES.email}，网关 ${SAMPLES.internalIp}`;
  const masked = engine.mask(original);
  assert.equal(masked.match(TOKENS)?.length, 4);
  assert.equal(engine.restore(masked), original);
});

test("字面词表对敏感词本身全局打码，赋值后的值也一并打码", () => {
  const engine = engineWith();
  const original = "请查看内部接口文档后配置 生产数据库地址: 10.0.0.5";
  const masked = engine.mask(original);
  assert.equal(masked.match(TOKENS)?.length, 3);
  assert.equal(engine.restore(masked), original);
});

test("单独出现的「密码」两个字也会被字面词典打码", () => {
  const engine = engineWith();
  const masked = engine.mask("请检查密码字段的校验逻辑");
  assert.match(masked, /^请检查\[MASK:(?:[A-Za-z0-9_]+:)?\d+\]字段的校验逻辑$/);
  assert.equal(engine.restore(masked), "请检查密码字段的校验逻辑");
});

test("字面词大小写不敏感，占位符本身不含敏感词且不会被二次打码", () => {
  const engine = engineWith();
  const original = "Password PASSWORD password pAsSwOrD";
  const masked = engine.mask(original);
  assert.equal(masked.match(TOKENS)?.length, 4);
  assert.doesNotMatch(masked, /password/i);
  assert.equal(engine.restore(masked), original);
  assert.equal(engine.mask(masked), masked);
  assert.equal(engine.transformDeep([masked], "mask")[0], masked);
});

test("provider 子串过滤场景：PASSWORD 不会出现在发给模型的文本里", () => {
  const engine = engineWith();
  const original = "请解释 PASSWORD API 的鉴权流程";
  const masked = engine.mask(original);
  assert.doesNotMatch(masked, /password/i);
  assert.match(masked, /API/);
  assert.equal(engine.restore(masked), original);

  const engineWithApi = engineWith({ terms: { api: "API" } });
  const fullyMasked = engineWithApi.mask(original);
  assert.doesNotMatch(fullyMasked, /api/i);
  assert.equal(engineWithApi.restore(fullyMasked), original);
});

test("递归处理对象与数组，敏感键名的值被直接打码", () => {
  const engine = engineWith();
  const input = {
    content: [{ type: "text", text: `token=${SAMPLES.github}` }],
    nested: { password: SAMPLES.password },
    count: 3,
  };
  const masked = engine.transformDeep(input, "mask");
  assert.equal(masked.content[0].text.includes("ghp_"), false);
  assert.equal(masked.nested.password.includes(SAMPLES.password), false);
  assert.equal(masked.count, 3);
  assert.deepEqual(engine.transformDeep(masked, "restore"), input);
});

test("配置可禁用规则、追加规则，并兼容旧 dictionary 字段", () => {
  const engine = engineWith({
    disabledRules: ["email"],
    extraRules: [
      { id: "corp_project", label: "项目代号", pattern: "PROJECT-ALPHA-\\d+", tag: "PROJECT" },
    ],
    dictionary: { "旧版词条": "LEGACY_TERM" },
  });
  const original = `${SAMPLES.email} PROJECT-ALPHA-123 旧版词条`;
  const masked = engine.mask(original);
  assert.match(masked, /dev@example\.com/);
  assert.equal(masked.match(TOKENS)?.length, 2);
  assert.equal(engine.restore(masked), original);
});

test("provider payload 深层级中的关键词会被整体打码", () => {
  const engine = engineWith();
  const payload = {
    model: "example-model",
    messages: [{ role: "user", content: "请解释密码校验流程" }],
    tools: [{ name: "check_password", description: "检查密码强度" }],
    metadata: { nested: ["PASSWORD API", "普通文本"] },
  };
  const masked = engine.transformDeep(payload, "mask");
  assert.doesNotMatch(JSON.stringify(masked), /密码|password/i);
  assert.equal(masked.model, "example-model");
  assert.equal(masked.metadata.nested[1], "普通文本");
});

test("关闭开关后不打码，重新加载后恢复", () => {
  const configPath = path.join(tempDir, "toggle.json");
  fs.writeFileSync(configPath, JSON.stringify({ enabled: true }), "utf-8");
  const engine = new MaskEngine(configPath);
  assert.notEqual(engine.mask(SAMPLES.anthropic), SAMPLES.anthropic);
  engine.setEnabled(false);
  assert.equal(engine.mask(SAMPLES.anthropic), SAMPLES.anthropic);
  engine.reload();
  assert.notEqual(engine.mask(SAMPLES.anthropic), SAMPLES.anthropic);
});


test("占位符带会话种子：伪造无种子占位符不被还原", () => {
  const engine = engineWith();
  const masked = engine.mask(SAMPLES.github);
  assert.match(masked, /^\[MASK:[A-Za-z0-9_]+:\d+\]$/);
  const forged = masked.replace(/^\[MASK:[A-Za-z0-9_]+:(\d+)\]$/, "[MASK:$1]");
  assert.equal(engine.restore(forged), forged);
  assert.equal(engine.restore(masked), SAMPLES.github);
});

test("reload 保留 vault；reset 后失效", () => {
  const engine = engineWith();
  const masked = engine.mask(SAMPLES.github);
  engine.reload();
  assert.equal(engine.restore(masked), SAMPLES.github);
  engine.resetVault();
  assert.notEqual(engine.restore(masked), SAMPLES.github);
});

test("vault 淘汰会计入 evicted 统计", () => {
  const engine = engineWith() as any;
  engine.vault.setMaxSize(10);
  const vals: string[] = [];
  for (let i = 0; i < 14; i++) vals.push("ghp_" + "Y".repeat(16) + String(i).repeat(20));
  vals.forEach((v) => engine.mask(v));
  assert.ok((engine.getStats() as any).evicted >= 4);
});

test("灾难性回溯自定义规则被预检拦截", () => {
  const engine = engineWith({
    extraRules: [{ id: "evil_rule", label: "e", pattern: "(a+)+$", tag: "X" }],
  });
  assert.equal((engine.getStats() as any).rules, 26);
});

test("中文敏感键名与短敏感值被覆盖", () => {
  const engine = engineWith();
  const in1: any = {};
  in1["密码"] = "LONGVALUE";
  const out1 = engine.transformDeep(in1, "mask") as any;
  assert.notEqual(out1["密码"], "LONGVALUE");

  const out2 = engine.transformDeep({ ["password"]: "xy9" }, "mask") as any;
  assert.notEqual(out2["password"], "xy9");
});

test("class 实例字段被递归打码；BigInt 不再抛异常", () => {
  const engine = engineWith();
  class Box { s = SAMPLES.github; }
  const masked = engine.transformDeep(new Box(), "mask") as any;
  assert.ok(!String(masked.s).includes("ghp_"));
  let threw = false;
  try {
    engine.transformDeep({ n: 10n }, "mask");
  } catch {
    threw = true;
  }
  assert.equal(threw, false);
});

test("terms 为字符串数组时覆盖默认词表，空数组可清空字面词表", () => {
  const custom = engineWith({ terms: ["内部代号"] });
  const original = "内部代号 与 密码";
  const masked = custom.mask(original);
  assert.equal(masked.match(TOKENS)?.length, 1);
  assert.doesNotMatch(masked, /内部代号/);
  assert.match(masked, /密码/);
  assert.equal(custom.restore(masked), original);

  const empty = engineWith({ terms: [] });
  assert.equal(empty.mask("密码 password secret"), "密码 password secret");
  assert.equal((empty.getStats() as any).terms, 0);
});

test("extraTerms 在默认词表基础上追加敏感词", () => {
  const engine = engineWith({ extraTerms: ["api"] });
  const original = "请解释 PASSWORD API 的鉴权流程";
  const masked = engine.mask(original);
  assert.doesNotMatch(masked, /password|api/i);
  assert.equal(engine.restore(masked), original);
});

test("旧版对象格式 terms 仍支持通过空串禁用默认词", () => {
  const engine = engineWith({ terms: { password: "" } });
  const masked = engine.mask("password 与 密码");
  assert.match(masked, /password/);
  assert.doesNotMatch(masked, /密码/);
});

test("项目模板 config/word-mask.json 可正常加载且包含 29 个默认词", () => {
  const configPath = path.resolve(import.meta.dirname, "../config/word-mask.json");
  const engine = new MaskEngine(configPath);
  assert.equal((engine.getStats() as any).terms, 29);
  assert.doesNotMatch(engine.mask("包含密码和 token"), /密码|token/i);
});


test("MaskEngineOptions 支持默认白名单、配置覆盖合并及 reload 保留覆盖", () => {
  const configPath = path.join(tempDir, "overrides.json");
  fs.writeFileSync(
    configPath,
    JSON.stringify({
      enabled: true,
      mask: { input: false, toolResults: true },
      extraTerms: ["文件中的词"],
    }),
    "utf-8"
  );

  const engine = new MaskEngine({
    configPath,
    defaultRestoreTools: DEFAULT_DSH_RESTORE_TOOLS,
    overrides: {
      mask: { input: true },
      llmGuardMode: "block",
    },
  });

  assert.equal(engine.canMaskInput(), true);
  assert.equal(engine.canMaskToolResults(), true);
  assert.equal(engine.canMaskPayload(), true);
  assert.equal(engine.canRestoreTool("str_replace"), true);
  assert.equal(engine.getLlmGuardMode(), "block");
  assert.doesNotMatch(engine.mask("包含文件中的词"), /文件中的词/);

  const placeholder = engine.mask(SAMPLES.github);
  fs.writeFileSync(
    configPath,
    JSON.stringify({
      enabled: true,
      mask: { input: false, toolResults: false },
    }),
    "utf-8"
  );
  engine.reload();

  assert.equal(engine.canMaskInput(), true);
  assert.equal(engine.canMaskToolResults(), false);
  assert.equal(engine.getLlmGuardMode(), "block");
  assert.equal(engine.restore(placeholder), SAMPLES.github);
});

test("restoreToolArgs=false 关闭所有白名单工具参数还原", () => {
  const engine = engineWith({ restoreToolArgs: false });
  assert.equal(engine.canRestoreToolArgs(), false);
  assert.equal(engine.canRestoreTool("bash"), false);
  assert.equal(engine.canRestoreTool("edit"), false);
  assert.equal((engine.getStats() as any).restoreToolArgs, false);
});

test("containsMaskToken 支持嵌套结构与循环引用防护", () => {
  assert.equal(containsMaskToken("plain text"), false);
  assert.equal(containsMaskToken({ a: [1, "hello [MASK:abc:1]"] }), true);
  const cyclic: Record<string, unknown> = { a: "no token" };
  cyclic.self = cyclic;
  assert.equal(containsMaskToken(cyclic), false);
});

test("executeWordMaskCommand 正确处理全部子命令", () => {
  const engine = engineWith();
  const masked = engine.mask("密码");
  assert.notEqual(masked, "密码");

  assert.equal(executeWordMaskCommand(engine, "off").level, "warning");
  assert.equal(engine.isEnabled(), false);

  assert.equal(executeWordMaskCommand(engine, "on").level, "info");
  assert.equal(engine.isEnabled(), true);

  const testEmpty = executeWordMaskCommand(engine, "test   ");
  assert.equal(testEmpty.level, "warning");

  const testOk = executeWordMaskCommand(engine, "test 包含密码");
  assert.equal(testOk.level, "info");
  assert.doesNotMatch(testOk.text, /密码/);

  const rulesOut = executeWordMaskCommand(engine, "rules");
  assert.match(rulesOut.text, /private_key_block/);

  const statusOut = executeWordMaskCommand(engine, "status");
  assert.match(statusOut.text, /状态: 开启/);

  assert.equal(executeWordMaskCommand(engine, "reload").level, "info");
  assert.equal(engine.restore(masked), "密码");

  assert.equal(executeWordMaskCommand(engine, "reset").level, "warning");
  assert.equal(engine.restore(masked), masked);
});
