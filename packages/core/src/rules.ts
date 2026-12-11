/**
 * word-mask 内置敏感信息规则（供 pi-word-mask 与 dsh-word-mask 共用）。
 *
 * 设计原则（沿用用户原始版本的字面词典语义）：
 * 1. DEFAULT_TERMS 里的敏感词只要出现就打码，包括「密码」这类通用名词本身。
 * 2. 正则规则作为补充，覆盖词典无法穷举的具体值：密钥、连接串、PII、内网地址等。
 * 3. 规则顺序即优先级：先处理结构化的私钥/长 token，再处理通用赋值，最后处理 PII。
 * 4. 所有规则都可以在配置文件（~/.pi/agent/word-mask.json 或 ~/.dsh/word-mask.json）中按 id 关闭或追加。
 */

export interface PatternRule {
  /** 规则 id，用于配置中启用/禁用 */
  id: string;
  /** 人类可读说明 */
  label: string;
  /** RegExp source（字符串形式，便于写进 JSON 配置） */
  pattern: string;
  /** RegExp flags，默认 "g" */
  flags?: string;
  /** 占位符标签，例如 OPENAI_KEY */
  tag: string;
  /** 需要打码的捕获组序号；不填表示打码整个匹配 */
  group?: number;
}

export const BUILTIN_RULES: PatternRule[] = [
  // ---------- 私钥 / 证书 ----------
  {
    id: "private_key_block",
    label: "PEM 私钥块",
    pattern: String.raw`-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY-----[\s\S]*?-----END (?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY-----`,
    tag: "PRIVATE_KEY",
  },

  // ---------- 各大厂商 API Key / Token ----------
  {
    id: "openai_key",
    label: "OpenAI / Anthropic 风格 API Key",
    pattern: String.raw`\bsk-(?:ant-)?[A-Za-z0-9_-]{20,}\b`,
    tag: "API_KEY",
  },
  {
    id: "google_api_key",
    label: "Google API Key",
    pattern: String.raw`\bAIza[0-9A-Za-z_-]{30,50}\b`,
    tag: "GOOGLE_KEY",
  },
  {
    id: "aws_access_key_id",
    label: "AWS Access Key ID",
    pattern: String.raw`\b(?:AKIA|ASIA)[0-9A-Z]{16}\b`,
    tag: "AWS_AKID",
  },
  {
    id: "github_token",
    label: "GitHub Personal Access Token",
    pattern: String.raw`\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b`,
    tag: "GITHUB_TOKEN",
  },
  {
    id: "gitlab_token",
    label: "GitLab Personal Access Token",
    pattern: String.raw`\bglpat-[A-Za-z0-9_-]{20,}\b`,
    tag: "GITLAB_TOKEN",
  },
  {
    id: "slack_token",
    label: "Slack Token",
    pattern: String.raw`\bxox[baprs]-[A-Za-z0-9-]{10,}\b`,
    tag: "SLACK_TOKEN",
  },
  {
    id: "stripe_key",
    label: "Stripe 密钥",
    pattern: String.raw`\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}\b`,
    tag: "STRIPE_KEY",
  },
  {
    id: "jwt",
    label: "JWT",
    pattern: String.raw`\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b`,
    tag: "JWT",
  },
  {
    id: "bearer_token",
    label: "Authorization: Bearer 值",
    pattern: String.raw`\bBearer\s+([A-Za-z0-9._~+/=-]{12,})`,
    tag: "BEARER",
    group: 1,
  },
  {
    id: "basic_auth",
    label: "Authorization: Basic 值",
    pattern: String.raw`\bBasic\s+([A-Za-z0-9+/=]{12,})`,
    tag: "BASIC_AUTH",
    group: 1,
  },

  // ---------- 赋值 / 配置中的秘密 ----------
  {
    id: "authorization_header",
    label: "Authorization 头或变量",
    pattern: String.raw`\bAuthorization\b\s*[:=]\s*["']?([^\n"',;}]+)`,
    flags: "gi",
    tag: "AUTH_HEADER",
    group: 1,
  },
  {
    id: "secret_assignment",
    label: "密码/密钥/令牌等赋值",
    pattern: String.raw`\b(?:password|passwd|pwd|secret|token|api[_-]?key|apikey|access[_-]?key|secret[_-]?key|private[_-]?key|client[_-]?secret|auth[_-]?key|db[_-]?password|database[_-]?password)\b\s*[:=]\s*["']?([^\s"'\`;,}\)]{4,})`,
    flags: "gi",
    tag: "SECRET",
    group: 1,
  },
  {
    id: "env_secret_assignment",
    label: "环境变量中的秘密",
    pattern: String.raw`\b(?:[A-Z][A-Z0-9_]*_)?(?:PASSWORD|PASSWD|SECRET|TOKEN|API_KEY|ACCESS_KEY|PRIVATE_KEY|CLIENT_SECRET|DATABASE_URL|DB_URL|REDIS_URL|AWS_SECRET_ACCESS_KEY)\s*=\s*["']?([^\s"'\`#]{4,})`,
    flags: "gi",
    tag: "ENV_SECRET",
    group: 1,
  },
  {
    id: "zh_secret_assignment",
    label: "中文语境的秘密赋值",
    pattern: String.raw`(?:密码|口令|密钥|令牌|私钥|访问密钥|数据库密码)\s*(?:是|为|[:：]|=)\s*["']?([^\s"',，。；;]{4,})`,
    flags: "g",
    tag: "SECRET",
    group: 1,
  },
  {
    id: "connection_uri",
    label: "带账号密码的连接串",
    pattern: String.raw`\b(?:mongodb(?:\+srv)?|postgres(?:ql)?|mysql|redis|amqp|mssql|ftp)://[^\s:/@"']+:[^\s:/@"']+@[^\s"'\`#,)]+`,
    flags: "gi",
    tag: "CONNECTION_STRING",
  },
  {
    id: "url_basic_auth",
    label: "URL 中的 Basic Auth",
    pattern: String.raw`\bhttps?://[^\s:/@"']+:[^\s:/@"']+@[^\s"'\`#,)]+`,
    flags: "gi",
    tag: "CREDENTIAL_URL",
  },
  {
    id: "query_secret",
    label: "URL 查询参数中的秘密",
    pattern: String.raw`[?&](?:token|access_token|api_key|apikey|key|secret|password|passwd|sig|signature|auth)=([^\s&#"'<]{4,})`,
    flags: "gi",
    tag: "QUERY_SECRET",
    group: 1,
  },
  {
    id: "cloud_account_id",
    label: "云账号 / 租户 ID",
    pattern: String.raw`\b(?:account[_-]?id|tenant[_-]?id|subscription[_-]?id)\b\s*[:=]\s*["']?([A-Za-z0-9-]{8,})`,
    flags: "gi",
    tag: "ACCOUNT_ID",
    group: 1,
  },
  {
    id: "weak_password",
    label: "常见默认/弱口令字面值",
    pattern: String.raw`\b(?:admin123|password123|p@ssw0rd|root1234|test1234|qwerty123|12345678)\b`,
    flags: "gi",
    tag: "WEAK_PASSWORD",
  },

  // ---------- 个人敏感信息 ----------
  {
    id: "cn_mobile",
    label: "中国大陆手机号",
    pattern: String.raw`(?<!\d)1[3-9]\d{9}(?!\d)`,
    tag: "PHONE",
  },
  {
    id: "cn_id_card",
    label: "中国大陆身份证号",
    pattern: String.raw`(?<!\d)\d{17}[\dXx](?!\d)`,
    tag: "ID_CARD",
  },
  {
    id: "bank_card",
    label: "银行卡号（需卡号上下文）",
    pattern: String.raw`(?:card[_-]?(?:no|number)|卡号)\s*[:=]\s*["']?(\d{16,19})`,
    flags: "gi",
    tag: "BANK_CARD",
    group: 1,
  },
  {
    id: "email",
    label: "邮箱地址",
    pattern: String.raw`\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b`,
    tag: "EMAIL",
  },

  // ---------- 内部基础设施 ----------
  {
    id: "private_ip",
    label: "内网 IP 地址",
    pattern: String.raw`\b(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3})\b`,
    tag: "INTERNAL_IP",
  },
  {
    id: "internal_host",
    label: "内部域名",
    pattern: String.raw`\b[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.(?:internal|corp|intranet|local|lan)\b`,
    flags: "gi",
    tag: "INTERNAL_HOST",
  },
];

/**
 * 默认字面敏感词表，沿用原始版本的语义：词本身只要出现就打码。
 * 上面的正则规则是补充，负责词典里没列到的具体值（token、连接串、手机号等）。
 * 用户可在配置文件中通过 terms 覆盖/清空，或通过 extraTerms 追加。
 */
export const DEFAULT_TERMS: readonly string[] = [
  // 中文通用敏感词
  "密码",
  "口令",
  "密钥",
  "私钥",
  "令牌",
  "访问密钥",
  "账号密码",
  "数据库密码",
  "管理员密码",
  "生产环境密钥",
  "生产数据库地址",
  "内网IP",
  "内网地址",
  "内部接口文档",
  "客户数据表",
  "密钥文件路径",
  // 开发场景常见英文敏感词
  "password",
  "passwd",
  "pwd",
  "secret",
  "token",
  "api_key",
  "apiKey",
  "access_key",
  "private_key",
  "client_secret",
  "authorization",
  "credential",
  "credentials",
];
