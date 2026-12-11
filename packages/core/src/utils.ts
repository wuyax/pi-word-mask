// 占位符必须是 opaque 的：不能把敏感词写进 token，否则 provider 的子串过滤仍会命中
export const TOKEN_SOURCE = String.raw`\[MASK:(?:[A-Za-z0-9_]+:)?\d+\]`;
export const TOKEN_RE = /\[MASK:(?:[A-Za-z0-9_]+:)?\d+\]/i;

export function truncate(value: string, max = 400): string {
  return value.length > max ? `${value.slice(0, max)}…（已截断）` : value;
}

/**
 * 序列化比较的容错版本：BigInt / 循环引用等 JSON.stringify 会抛错。
 * 任一序列化失败时视为“有变化”，避免异常中断 hook 链。
 */
export function safeSerialize(value: unknown): string | null {
  try {
    return JSON.stringify(value);
  } catch {
    return null;
  }
}

export function safeEquals(a: unknown, b: unknown): boolean {
  const sa = safeSerialize(a);
  if (sa === null) return false;
  return sa === safeSerialize(b);
}

/** 递归检测任意数据结构中是否包含 [MASK:...] 占位符，带循环引用防护。 */
export function containsMaskToken(value: unknown, seen = new WeakSet<object>()): boolean {
  if (typeof value === "string") {
    return TOKEN_RE.test(value);
  }
  if (!value || typeof value !== "object") {
    return false;
  }
  if (seen.has(value)) {
    return false;
  }
  seen.add(value);
  if (Array.isArray(value)) {
    return value.some((item) => containsMaskToken(item, seen));
  }
  for (const item of Object.values(value as Record<string, unknown>)) {
    if (containsMaskToken(item, seen)) return true;
  }
  return false;
}
