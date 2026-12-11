import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { randomBytes } from "node:crypto";
import {
  BUILTIN_RULES,
  DEFAULT_TERMS,
  type PatternRule,
} from "./rules.ts";
import { TOKEN_RE, TOKEN_SOURCE } from "./utils.ts";

export const DEFAULT_PI_RESTORE_TOOLS: readonly string[] = [
  "bash",
  "powershell",
  "read",
  "write",
  "edit",
  "grep",
  "find",
  "ls",
];

export const DEFAULT_RESTORE_TOOLS = DEFAULT_PI_RESTORE_TOOLS;

export const DEFAULT_DSH_RESTORE_TOOLS: readonly string[] = [
  "bash",
  "pwsh",
  "powershell",
  "read",
  "write",
  "edit",
  "apply_patch",
  "glob",
  "grep",
  "view",
  "create",
  "str_replace",
  "insert",
  "find",
  "ls",
];

export type LlmGuardMode = "mask" | "block" | "warn";

export interface WordMaskConfig {
  /** 总开关 */
  enabled?: boolean;
  /** 旧版配置字段，兼容数组或对象写法 */
  dictionary?: string[] | Record<string, string>;
  /** 字面敏感词列表（传入数组时覆盖默认词表，[] 可清空；兼容旧版对象格式） */
  terms?: string[] | Record<string, string>;
  /** 在默认词表或 terms 基础上追加敏感词 */
  extraTerms?: string[];
  /** 允许在执行前把占位符还原成真实值的本地工具白名单 */
  restoreTools?: string[];
  /** 是否在白名单工具执行前自动还原参数中的占位符（默认 true） */
  restoreToolArgs?: boolean;
  /** LLM 请求兜底网关遇到未打码敏感信息时的处理策略（默认 "mask"） */
  llmGuardMode?: LlmGuardMode;
  /** 按规则 id 禁用内置规则 */
  disabledRules?: string[];
  /** 追加自定义正则规则 */
  extraRules?: PatternRule[];
  /** 各拦截点开关 */
  mask?: {
    input?: boolean;
    toolResults?: boolean;
    context?: boolean;
    systemPrompt?: boolean;
    /** 发送请求前对整个 payload / options 做最后一次打码 */
    payload?: boolean;
  };
  /** 占位符保管库上限，超出后淘汰最早的条目 */
  maxVaultSize?: number;
}

export interface MaskEngineOptions {
  configPath?: string;
  defaultRestoreTools?: readonly string[];
  overrides?: Partial<WordMaskConfig>;
}

interface CompiledRule {
  rule: PatternRule;
  regex: RegExp;
  group: number;
}

interface ResolvedConfig {
  enabled: boolean;
  terms: string[];
  restoreTools: string[];
  restoreToolArgs: boolean;
  llmGuardMode: LlmGuardMode;
  disabledRules: string[];
  extraRules: PatternRule[];
  mask: {
    input: boolean;
    toolResults: boolean;
    context: boolean;
    systemPrompt: boolean;
    payload: boolean;
  };
  maxVaultSize: number;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** 结构化数据里这些键名对应的字符串值直接视为秘密。 */
const SENSITIVE_KEY_RE =
  /^(?:password|passwd|pwd|secret|token|api[_-]?key|apikey|access[_-]?key|secret[_-]?key|private[_-]?key|client[_-]?secret|authorization|credential|credentials|cookie|session[_-]?id|密码|口令|密钥|访问密钥)$/i;

function addTerm(termMap: Map<string, string>, term: unknown): void {
  if (typeof term !== "string" || term.length === 0) return;
  const key = term.toLowerCase();
  if (!termMap.has(key)) termMap.set(key, term);
}

function mergeLegacyTerms(
  termMap: Map<string, string>,
  source: string[] | Record<string, string> | undefined
): void {
  if (!source) return;
  if (Array.isArray(source)) {
    for (const term of source) addTerm(termMap, term);
    return;
  }
  if (typeof source === "object") {
    for (const [term, value] of Object.entries(source)) {
      if (typeof value !== "string" || term.length === 0) continue;
      if (value.length === 0) {
        termMap.delete(term.toLowerCase());
      } else {
        addTerm(termMap, term);
      }
    }
  }
}

function resolveTerms(raw: WordMaskConfig): string[] {
  const termMap = new Map<string, string>();
  if (Array.isArray(raw.terms)) {
    for (const term of raw.terms) addTerm(termMap, term);
  } else {
    for (const term of DEFAULT_TERMS) addTerm(termMap, term);
    mergeLegacyTerms(termMap, raw.dictionary);
    mergeLegacyTerms(termMap, raw.terms);
  }
  if (Array.isArray(raw.extraTerms)) {
    for (const term of raw.extraTerms) addTerm(termMap, term);
  }
  return [...termMap.values()];
}

const APPEND_ARRAY_KEYS = new Set(["extraTerms", "disabledRules", "extraRules"]);

function mergeConfig(
  base: WordMaskConfig,
  overrides?: Partial<WordMaskConfig>
): WordMaskConfig {
  if (!overrides) return base;
  const merged: WordMaskConfig = { ...base };
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) continue;
    if (key === "mask" && typeof value === "object" && value !== null) {
      merged.mask = { ...base.mask, ...value };
    } else if (APPEND_ARRAY_KEYS.has(key) && Array.isArray(value)) {
      const existing = (base as Record<string, unknown>)[key];
      (merged as Record<string, unknown>)[key] = [
        ...(Array.isArray(existing) ? existing : []),
        ...value,
      ];
    } else {
      (merged as Record<string, unknown>)[key] = value;
    }
  }
  return merged;
}

export function defaultConfigPath(): string {
  return process.env.PI_WORD_MASK_CONFIG
    ? path.resolve(process.env.PI_WORD_MASK_CONFIG)
    : path.join(os.homedir(), ".pi", "agent", "word-mask.json");
}

export function readConfigFile(configPath: string): WordMaskConfig {
  try {
    if (!fs.existsSync(configPath)) return {};
    const raw = JSON.parse(fs.readFileSync(configPath, "utf-8")) as WordMaskConfig;
    if (!raw || typeof raw !== "object") return {};
    return raw;
  } catch (err) {
    console.error(`[word-mask] 读取配置失败，使用默认配置: ${String(err)}`);
    return {};
  }
}

/** 占位符与真实值的会话内保管库；真实值不会写回模型上下文。 */
class TokenVault {
  private tokenToValue = new Map<string, string>();
  private valueToToken = new Map<string, string>();
  private seq = 0;
  private readonly seed: string;
  private evicted = 0;
  private maxSize: number;

  constructor(maxSize: number) {
    this.maxSize = maxSize;
    // session-scoped random seed: opaque, unpredictable placeholders
    this.seed = randomBytes(4).toString("base64url").replace(/[^A-Za-z0-9_]/g, "x");
  }

  public setMaxSize(size: number): void {
    this.maxSize = Math.max(10, Math.floor(size));
    while (this.tokenToValue.size > this.maxSize) {
      const oldest = this.tokenToValue.keys().next().value as string | undefined;
      if (!oldest) break;
      const value = this.tokenToValue.get(oldest);
      this.tokenToValue.delete(oldest);
      this.evicted++;
      console.warn(`[word-mask] vault 达到上限，占位符 ${oldest} 已被淘汰，其真实值无法再还原`);
      if (value !== undefined) this.valueToToken.delete(value);
    }
  }

  public clear(): void {
    this.tokenToValue.clear();
    this.valueToToken.clear();
  }

  public size(): number {
    return this.tokenToValue.size;
  }

  public tokenize(value: string): string {
    const existing = this.valueToToken.get(value);
    if (existing) return existing;

    if (this.tokenToValue.size >= this.maxSize) {
      const oldest = this.tokenToValue.keys().next().value as string | undefined;
      if (oldest) {
        const oldValue = this.tokenToValue.get(oldest);
        this.tokenToValue.delete(oldest);
        this.evicted++;
        console.warn(`[word-mask] vault 达到上限，占位符 ${oldest} 已被淘汰，其真实值无法再还原`);
        if (oldValue !== undefined) this.valueToToken.delete(oldValue);
      }
    }

    // 占位符本体不包含任何标签或敏感词，避免触发 provider 的子串过滤
    const placeHolder = `[MASK:${this.seed}:${++this.seq}]`;
    this.tokenToValue.set(placeHolder, value);
    this.valueToToken.set(value, placeHolder);
    return placeHolder;
  }

  public evictedCount(): number {
    return this.evicted;
  }

  public restore(text: string): string {
    return text.replace(/\[MASK:(?:[A-Za-z0-9_]+:)?\d+\]/g, (token) => {
      return this.tokenToValue.get(token) ?? token;
    });
  }
}

/**
 * 仅用于用户自定义规则预检：识别常见的嵌套量词 / 量词叠加等灾难性回溯结构。
 */
function isDangerousPattern(pattern: string): boolean {
  // (a+)+ / (a*)* / (x+)+ 等：组内以量词收尾且组外再套量词
  if (/[+*]\)\s*[+*]/.test(pattern)) return true;
  // 量词叠加（a++ / a*+ 等非法写法）
  if (/[+*][+*]/.test(pattern)) return true;
  return false;
}

/** 单次 mask() 中所有规则替换回调的执行预算，防止长文本或异常正则拖垮调用。 */
const MASK_BUDGET = 200000;

export class MaskEngine {
  private config!: ResolvedConfig;
  private compiledRules: CompiledRule[] = [];
  private literalRegex: RegExp | null = null;
  private literalTerms: string[] = [];
  private vault: TokenVault;
  private readonly defaultRestoreTools: readonly string[];
  private readonly overrides?: Partial<WordMaskConfig>;
  public readonly configPath: string;

  constructor(configPathOrOptions: string | MaskEngineOptions = defaultConfigPath()) {
    const opts: MaskEngineOptions =
      typeof configPathOrOptions === "string"
        ? { configPath: configPathOrOptions }
        : configPathOrOptions;

    this.configPath = opts.configPath ?? defaultConfigPath();
    this.defaultRestoreTools = opts.defaultRestoreTools ?? DEFAULT_RESTORE_TOOLS;
    this.overrides = opts.overrides;
    this.vault = new TokenVault(1000);
    this.reload();
  }

  public reload(): void {
    const fileRaw = readConfigFile(this.configPath);
    const raw = mergeConfig(fileRaw, this.overrides);
    const disabled = new Set(Array.isArray(raw.disabledRules) ? raw.disabledRules : []);
    const extraRules = Array.isArray(raw.extraRules)
      ? raw.extraRules.filter(
          (rule): rule is PatternRule =>
            !!rule && typeof rule.id === "string" && typeof rule.pattern === "string"
        )
      : [];

    this.config = {
      enabled: raw.enabled ?? true,
      terms: resolveTerms(raw),
      restoreTools: Array.isArray(raw.restoreTools)
        ? raw.restoreTools
        : [...this.defaultRestoreTools],
      restoreToolArgs: raw.restoreToolArgs ?? true,
      llmGuardMode:
        raw.llmGuardMode === "block" || raw.llmGuardMode === "warn"
          ? raw.llmGuardMode
          : "mask",
      disabledRules: [...disabled],
      extraRules,
      mask: {
        input: raw.mask?.input ?? true,
        toolResults: raw.mask?.toolResults ?? true,
        context: raw.mask?.context ?? true,
        systemPrompt: raw.mask?.systemPrompt ?? true,
        payload: raw.mask?.payload ?? true,
      },
      maxVaultSize: raw.maxVaultSize ?? 1000,
    };

    // 保留 vault：会话内已发出的占位符必须继续可还原；仅重建规则定义
    this.vault.setMaxSize(this.config.maxVaultSize);
    this.compile();
  }

  private compile(): void {
    this.compiledRules = [];
    const extraIds = new Set(this.config.extraRules.map((r) => r.id));
    for (const rule of [...BUILTIN_RULES, ...this.config.extraRules]) {
      if (this.config.disabledRules.includes(rule.id)) continue;
      // 仅对用户自定义规则做灾难性回溯预检；内置规则视为可信
      if (extraIds.has(rule.id) && isDangerousPattern(rule.pattern)) {
        console.error(`[word-mask] 自定义规则 ${rule.id} 疑似存在灾难性回溯风险，已跳过编译`);
        continue;
      }
      try {
        const flags = rule.flags ?? "g";
        const regex = new RegExp(rule.pattern, flags.includes("g") ? flags : `${flags}g`);
        // 追加一个空的分支，使 exec("") 必定命中，从而安全统计捕获组数量
        let groupCount = 0;
        try {
          groupCount = (new RegExp(`${rule.pattern}|`).exec("")?.length ?? 1) - 1;
        } catch {
          groupCount = 0;
        }
        const group =
          typeof rule.group === "number" && rule.group >= 1 && rule.group <= groupCount
            ? rule.group
            : 0;
        this.compiledRules.push({ rule, regex, group });
      } catch (err) {
        console.error(`[word-mask] 规则 ${rule.id} 编译失败: ${String(err)}`);
      }
    }

    this.literalTerms = [...this.config.terms].sort((a, b) => b.length - a.length);
    // 大小写不敏感匹配；把占位符放在第一个分支，匹配到就原样返回，防止二次打码嵌套
    this.literalRegex = this.literalTerms.length
      ? new RegExp(
          `${TOKEN_SOURCE}|${this.literalTerms.map(escapeRegExp).join("|")}`,
          "gi"
        )
      : null;
  }

  public isEnabled(): boolean {
    return this.config.enabled;
  }

  public setEnabled(enabled: boolean): void {
    this.config.enabled = enabled;
  }

  /** 显式清空占位符保管库（/word-mask reset）；reload 不再清空。 */
  public resetVault(): void {
    this.vault.clear();
  }

  public canMaskInput(): boolean {
    return this.config.enabled && this.config.mask.input;
  }

  public canMaskToolResults(): boolean {
    return this.config.enabled && this.config.mask.toolResults;
  }

  public canMaskContext(): boolean {
    return this.config.enabled && this.config.mask.context;
  }

  public canMaskSystemPrompt(): boolean {
    return this.config.enabled && this.config.mask.systemPrompt;
  }

  public canMaskPayload(): boolean {
    return this.config.enabled && this.config.mask.payload;
  }

  public canRestoreToolArgs(): boolean {
    return this.config.enabled && this.config.restoreToolArgs;
  }

  public canRestoreTool(toolName: string): boolean {
    return (
      this.config.enabled &&
      this.config.restoreToolArgs &&
      this.config.restoreTools.includes(toolName)
    );
  }

  public getLlmGuardMode(): LlmGuardMode {
    return this.config.llmGuardMode;
  }

  /** 打码一段文本，返回替换后的文本。 */
  public mask(text: string): string {
    if (!this.config.enabled || !text) return text;

    let output = text;
    let budget = MASK_BUDGET;
    let budgetExceeded = false;

    for (const { regex, group } of this.compiledRules) {
      regex.lastIndex = 0;
      output = output.replace(regex, (match: string, ...args: unknown[]) => {
        if (--budget <= 0) {
          budgetExceeded = true;
          return match;
        }
        // 已经被打码过的内容不再重复处理，避免占位符嵌套导致无法还原
        if (TOKEN_RE.test(match)) return match;

        if (group === 0) return this.vault.tokenize(match);

        const captured = args[group - 1];
        if (typeof captured !== "string" || captured.length === 0 || TOKEN_RE.test(captured)) {
          return match;
        }
        const offset = match.indexOf(captured);
        if (offset < 0) return match;
        return (
          match.slice(0, offset) +
          this.vault.tokenize(captured) +
          match.slice(offset + captured.length)
        );
      });
    }

    if (this.literalRegex) {
      this.literalRegex.lastIndex = 0;
      output = output.replace(this.literalRegex, (match: string) => {
        if (--budget <= 0) {
          budgetExceeded = true;
          return match;
        }
        // 已经是占位符则原样保留，避免上下文/工具结果二次打码时嵌套
        if (TOKEN_RE.test(match)) return match;
        // 与原始版本一致：词本身出现即打码，且大小写不敏感
        return this.vault.tokenize(match);
      });
    }

    if (budgetExceeded) {
      console.warn("[word-mask] 单次打码替换预算耗尽，输出可能未完全打码");
    }
    return output;
  }

  public restore(text: string): string {
    if (!this.config.enabled || !text) return text;
    return this.vault.restore(text);
  }

  /** 递归处理任意 JSON 结构中的字符串。 */
  public transformDeep<T>(value: T, mode: "mask" | "restore"): T {
    if (!this.config.enabled || value === null || value === undefined) return value;
    if (typeof value === "string") {
      return (mode === "mask" ? this.mask(value) : this.restore(value)) as T;
    }
    if (Array.isArray(value)) {
      return value.map((item) => this.transformDeep(item, mode)) as T;
    }
    if (typeof value === "object") {
      const proto = Object.getPrototypeOf(value);
      if (proto === Object.prototype || proto === null) {
        const out: Record<string, unknown> = {};
        for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
          if (
            mode === "mask" &&
            typeof item === "string" &&
            SENSITIVE_KEY_RE.test(key) &&
            !TOKEN_RE.test(item)
          ) {
            out[key] = this.vault.tokenize(item);
          } else {
            out[key] = this.transformDeep(item, mode);
          }
        }
        return out as T;
      }
      // 非普通对象：递归可枚举自有属性（class 实例等）；内置值对象类型跳过
      const ctor: string =
        (value as { constructor?: { name?: string } }).constructor?.name ?? "";
      if (
        ctor === "Map" ||
        ctor === "Set" ||
        ctor === "Date" ||
        ctor === "RegExp" ||
        ctor === "Promise" ||
        ctor === "ArrayBuffer"
      ) {
        return value;
      }
      for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
        (value as Record<string, unknown>)[key] = this.transformDeep(item, mode);
      }
      return value;
    }
    return value;
  }

  public listRules(): Array<{ id: string; label: string; tag: string; enabled: boolean }> {
    const all = [...BUILTIN_RULES, ...this.config.extraRules];
    return all.map((rule) => ({
      id: rule.id,
      label: rule.label,
      tag: rule.tag,
      enabled: !this.config.disabledRules.includes(rule.id),
    }));
  }

  public getStats(): Record<string, unknown> {
    return {
      enabled: this.config.enabled,
      configPath: this.configPath,
      configExists: fs.existsSync(this.configPath),
      rules: this.compiledRules.length,
      terms: this.literalTerms.length,
      vaultSize: this.vault.size(),
      evicted: this.vault.evictedCount(),
      restoreTools: this.config.restoreTools,
      restoreToolArgs: this.config.restoreToolArgs,
      llmGuardMode: this.config.llmGuardMode,
      disabledRules: this.config.disabledRules,
      mask: this.config.mask,
    };
  }
}
