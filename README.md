# word-mask（pi-agent & DeepSeek Harness 双插件套件）

面向 **`pi-coding-agent`** 与 **DeepSeek Harness (`@deepseek-ai/dsh`)** 的文字打码扩展套件：在文本进入模型上下文、会话日志或发往模型服务商（provider）前，自动将敏感词、密钥凭据、个人隐私信息与内网地址替换为**会话级不透明占位符** `[MASK:<seed>:<seq>]`，并仅在白名单本地工具执行前还原真实值。

仓库采用 Monorepo 结构，构建产物包含两个独立且自包含的插件包：

- [packages/pi-word-mask](packages/pi-word-mask/README.md)：用于 `pi-coding-agent` 的扩展插件（根目录 [index.ts](index.ts) 保持向后兼容转发）。
- [packages/dsh-word-mask](packages/dsh-word-mask/README.md)：用于 DeepSeek Harness (`dsh`) 的 Cordis 插件 Bundle（含 `cordis.patch.yml`）。
- [packages/core](packages/core/package.json)：两插件共用的核心引擎（`MaskEngine`、`TokenVault`、`BUILTIN_RULES`、`DEFAULT_TERMS`、通用 `/word-mask` 命令处理器）。

---

## 工作原理

### pi-agent 数据流

```text
用户输入        --[input: mask]-->                模型上下文（占位符）
系统提示词      --[before_agent_start: mask]-->   模型上下文（占位符）
本地工具参数    --[tool_call: restore]-->         白名单本地工具（还原真实值）
本地工具输出    --[tool_result: mask]-->          模型上下文（占位符）
历史消息        --[context / context_with_system: mask]--> 模型上下文（兜底）
完整请求载荷    --[before_provider_request: mask]--> provider（最后一道闸门）
```

### DeepSeek Harness (`dsh`) 数据流

```text
用户输入        --[agent/pre-step: mask]-->           会话日志 & 模型上下文（占位符）
系统提示词      --[system-prompt/assemble: mask]-->   PromptAssembly（占位符）
本地工具参数    --[tools/execute: restore]-->         白名单本地工具（仅含占位符时还原真实值）
本地工具输出    --[tools/post-execute: mask]-->       PostToolDecision（占位符）
最终请求载荷    --[llm/stream: mask / block / warn]--> provider（最后一道闸门）
```

### 读写文件闭环示例

同一明文在当前会话中会复用同一个占位符，因此可以在敏感词被打码的情况下正常修改本地文档：

1. 工具读取文档 `"需用户输入密码"` → 输出打码将 `"密码"` 替换为 `[MASK:a1b2c3:1]`，模型看到 `"需用户输入[MASK:a1b2c3:1]"`。
2. 用户发送指令 `"把「需用户输入密码」改为「需要用户输入密码」"` → 输入打码复用同一占位符，模型看到 `"把「需用户输入[MASK:a1b2c3:1]」改为「需要用户输入[MASK:a1b2c3:1]」"`。
3. 模型调用 `edit` / `write` → 命中白名单后在本地工具执行前将占位符还原为 `"密码"`，最终准确匹配并写入 `"需要用户输入密码"`。

---

## 安装与使用

### 构建自包含产物

```bash
npm run build
```

构建后，`packages/pi-word-mask/dist/` 与 `packages/dsh-word-mask/dist/` 均包含完整的编译结果与内联 `core/` 模块，可直接独立安装，无需额外运行 `npm install`。

### 安装到 pi-agent

指向仓库根目录（向后兼容 [index.ts](index.ts)）或 [packages/pi-word-mask](packages/pi-word-mask/package.json) 即可。

### 安装到 DeepSeek Harness (`dsh`)

```bash
dsh plugin --profile web add ./packages/dsh-word-mask
```

---

## 打码能力

### 1. 字面敏感词表（`DEFAULT_TERMS`）

内置 **29** 个中英文高频敏感词，只要文本中出现即全局打码（不依赖赋值上下文）：

- **中文**：`密码`、`口令`、`密钥`、`私钥`、`令牌`、`访问密钥`、`账号密码`、`数据库密码`、`管理员密码`、`生产环境密钥`、`生产数据库地址`、`内网IP`、`内网地址`、`内部接口文档`、`客户数据表`、`密钥文件路径`
- **英文**：`password`、`passwd`、`pwd`、`secret`、`token`、`api_key`、`apiKey`、`access_key`、`private_key`、`client_secret`、`authorization`、`credential`、`credentials`

特性：
- 匹配大小写不敏感，按词长降序优先匹配（如优先匹配 `数据库密码`，再匹配 `密码`）。
- 占位符本体 `[MASK:<seed>:<seq>]` 不包含任何敏感词或标签名，避免触发 provider 侧的子串过滤，且不会被二次嵌套打码。

### 2. 内置正则规则（`BUILTIN_RULES`）

内置 **26** 条结构化正则规则，覆盖词典无法穷举的具体凭据与敏感值：

- **私钥 / 证书**：PEM 私钥块（`private_key_block`）
- **API Key / Token**：OpenAI / Anthropic（`openai_key`）、Google（`google_api_key`）、AWS Access Key ID（`aws_access_key_id`）、GitHub PAT（`github_token`）、GitLab PAT（`gitlab_token`）、Slack Token（`slack_token`）、Stripe（`stripe_key`）、JWT（`jwt`）、`Authorization: Bearer`（`bearer_token`）、`Authorization: Basic`（`basic_auth`）
- **赋值 / 配置 / 连接串**：`Authorization` 头（`authorization_header`）、常见英文秘密赋值（`secret_assignment`）、环境变量赋值（`env_secret_assignment`）、中文语境秘密赋值（`zh_secret_assignment`）、带账号密码的连接串（`connection_uri`）、URL Basic Auth（`url_basic_auth`）、URL 查询参数秘密（`query_secret`）、云账号/租户 ID（`cloud_account_id`）、常见弱口令字面值（`weak_password`）
- **个人敏感信息**：中国大陆手机号（`cn_mobile`）、身份证号（`cn_id_card`）、带上下文银行卡号（`bank_card`）、邮箱地址（`email`）
- **内部基础设施**：内网 IP（`private_ip`）、内部域名（`internal_host`）

### 3. 结构化敏感键名

在 `transformDeep` 递归处理对象/数组时，若键名匹配 `password`、`passwd`、`pwd`、`secret`、`token`、`api_key`、`access_key`、`private_key`、`client_secret`、`authorization`、`credential(s)`、`cookie`、`session_id`、`密码`、`口令`、`密钥`、`访问密钥` 等，其对应的字符串值会直接整体打码。

---

## 配置说明

- **pi-agent 默认路径**：`~/.pi/agent/word-mask.json`（可通过 `PI_WORD_MASK_CONFIG` 覆盖）
- **DeepSeek Harness (`dsh`) 默认路径**：`~/.dsh/word-mask.json`（可通过 `DSH_WORD_MASK_CONFIG` 或 `cordis.patch.yml` 中的 `config.configPath` 覆盖；`cordis.patch.yml` 的 `config` 字段会叠加覆盖 JSON 配置）

项目内提供了配置模板：[config/word-mask.json](config/word-mask.json) 与 [packages/dsh-word-mask/config/word-mask.json](packages/dsh-word-mask/config/word-mask.json)。

### 字段说明

| 字段 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `enabled` | `boolean` | `true` | 扩展总开关。 |
| `terms` | `string[] \| Record<string, string>` | 内置 29 词 | 传入 `string[]` 时**覆盖**默认字面词表（`[]` 可清空）；省略时使用 `DEFAULT_TERMS`。同时兼容旧版对象格式及 `dictionary` 字段（值为 `""` 可禁用对应默认词）。 |
| `extraTerms` | `string[]` | `[]` | 在默认词表或 `terms` 基础上追加敏感词（大小写不敏感去重）。 |
| `restoreTools` | `string[]` | 见各插件默认 | 允许在执行前将占位符还原为真实值的本地工具白名单。 |
| `restoreToolArgs` | `boolean` | `true` | 是否启用白名单工具参数自动还原（在 `dsh` 中设为 `false` 可退化为纯打码模式）。 |
| `llmGuardMode` | `"mask" \| "block" \| "warn"` | `"mask"` | `dsh` `llm/stream` 最后一道闸门发现未打码敏感信息时的策略。 |
| `disabledRules` | `string[]` | `[]` | 按规则 `id` 禁用指定内置规则或追加规则。 |
| `extraRules` | `PatternRule[]` | `[]` | 追加自定义正则规则；加载时会预检嵌套/叠加量词以防灾难性回溯。 |
| `mask` | `object` | 全部 `true` | 分阶段开关：`input`、`toolResults`、`context`、`systemPrompt`、`payload`。 |
| `maxVaultSize` | `number` | `1000` | 占位符保管库最大容量（最小有效值为 `10`），超出后按 FIFO 淘汰最早条目。 |

---

## 会话命令

在 `pi` 与 `dsh` 会话中均支持 `/word-mask` 命令：

| 命令 | 作用 |
| --- | --- |
| `/word-mask` 或 `/word-mask status` | 查看当前开关状态、生效规则数、字面词数、占位符数量及配置文件路径 |
| `/word-mask on` | 开启打码（当前会话） |
| `/word-mask off` | 关闭打码（当前会话） |
| `/word-mask reload` | 重新读取配置文件并重建规则（**保留**当前会话已生成的占位符映射） |
| `/word-mask reset` | 清空占位符保管库（清空后此前发出的占位符将无法还原） |
| `/word-mask rules` | 列出所有内置与自定义规则的启用状态 |
| `/word-mask test <文本>` | 测试一段文本经过当前规则打码后的结果 |

---

## 开发与测试

要求支持 `--experimental-strip-types` 的 Node.js 环境（如 Node.js 22.6+）：

```bash
npm run build
npm test
# 或一键构建并测试
npm run test:all
```

### 目录结构

```text
.
├── index.ts                           # pi-agent 向后兼容入口
├── package.json                       # Monorepo workspace 与构建/测试脚本
├── scripts/build.mjs                  # 零依赖 ESM 构建脚本（生成双插件自包含 dist/）
├── config/word-mask.json              # 共享配置模板
├── packages/
│   ├── core/                          # 共享核心打码/还原引擎与通用命令处理器
│   ├── pi-word-mask/                  # pi-agent 扩展插件（含独立 package.json 与 dist/）
│   └── dsh-word-mask/                 # DeepSeek Harness (dsh) 插件 Bundle（含 cordis.patch.yml 与 dist/）
└── tests/
    ├── engine.test.ts                 # core 引擎、规则与命令单元测试
    ├── pi-word-mask.test.ts           # pi-agent 扩展闭环集成测试
    ├── dsh-word-mask.test.ts          # dsh Cordis 插件全链路集成测试
    └── dist-smoke.test.ts             # 编译后双插件 dist/ 自包含加载冒烟测试
```
