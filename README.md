# pi-word-mask

面向 `pi-coding-agent` 的文字打码扩展：在文本进入模型上下文或发往模型服务商（provider）前，自动将敏感词、密钥凭据、个人隐私信息与内网地址替换为**会话级不透明占位符** `[MASK:<seed>:<seq>]`，并仅在白名单本地工具执行前还原真实值。

## 工作原理

扩展通过以下 Hook 拦截完整数据流，确保真实敏感内容只留在本地内存 `TokenVault` 中，不会泄露给模型或 provider：

```text
用户输入        --[input: mask]-->                模型上下文（占位符）
系统提示词      --[before_agent_start: mask]-->   模型上下文（占位符）
本地工具参数    --[tool_call: restore]-->         白名单本地工具（还原真实值）
本地工具输出    --[tool_result: mask]-->          模型上下文（占位符）
历史消息        --[context / context_with_system: mask]--> 模型上下文（兜底）
完整请求载荷    --[before_provider_request: mask]--> provider（最后一道闸门）
```

### 读写文件闭环示例

同一明文在当前会话中会复用同一个占位符，因此可以在敏感词被打码的情况下正常修改本地文档：

1. 工具读取文档 `"需用户输入密码"` → `tool_result` 将 `"密码"` 替换为 `[MASK:a1b2c3:1]`，模型看到 `"需用户输入[MASK:a1b2c3:1]"`。
2. 用户发送指令 `"把「需用户输入密码」改为「需要用户输入密码」"` → `input` 复用同一占位符，模型看到 `"把「需用户输入[MASK:a1b2c3:1]」改为「需要用户输入[MASK:a1b2c3:1]」"`。
3. 模型调用 `edit` / `write` → `tool_call`（命中白名单）在工具执行前将占位符还原为 `"密码"`，最终准确匹配并写入 `"需要用户输入密码"`。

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

默认配置文件路径为 `~/.pi/agent/word-mask.json`，也可以通过环境变量 `PI_WORD_MASK_CONFIG` 指定自定义路径；如果配置文件不存在，将使用全部内置默认配置。项目内提供了配置模板 [config/word-mask.json](config/word-mask.json)。

```json
{
  "enabled": true,
  "terms": [
    "密码",
    "口令",
    "密钥"
  ],
  "extraTerms": [
    "内部项目代号"
  ],
  "restoreTools": [
    "bash",
    "powershell",
    "read",
    "write",
    "edit",
    "grep",
    "find",
    "ls"
  ],
  "disabledRules": [],
  "extraRules": [
    {
      "id": "corp_project",
      "label": "项目代号",
      "pattern": "PROJECT-ALPHA-\\d+",
      "flags": "g",
      "tag": "PROJECT"
    }
  ],
  "mask": {
    "input": true,
    "toolResults": true,
    "context": true,
    "systemPrompt": true,
    "payload": true
  },
  "maxVaultSize": 1000
}
```

### 字段说明

| 字段 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `enabled` | `boolean` | `true` | 扩展总开关。 |
| `terms` | `string[] \| Record<string, string>` | 内置 29 词 | 传入 `string[]` 时**覆盖**默认字面词表（`[]` 可清空）；省略时使用 `DEFAULT_TERMS`。同时兼容旧版对象格式及 `dictionary` 字段（值为 `""` 可禁用对应默认词）。 |
| `extraTerms` | `string[]` | `[]` | 在默认词表或 `terms` 基础上追加敏感词（大小写不敏感去重）。 |
| `restoreTools` | `string[]` | `["bash", "powershell", "read", "write", "edit", "grep", "find", "ls"]` | 允许在 `tool_call` 执行前将占位符还原为真实值的本地工具白名单。 |
| `disabledRules` | `string[]` | `[]` | 按规则 `id` 禁用指定内置规则或追加规则。 |
| `extraRules` | `PatternRule[]` | `[]` | 追加自定义正则规则；加载时会预检嵌套/叠加量词以防灾难性回溯。 |
| `mask` | `object` | 全部 `true` | 分阶段开关：`input`、`toolResults`、`context`、`systemPrompt`、`payload`。 |
| `maxVaultSize` | `number` | `1000` | 占位符保管库最大容量（最小有效值为 `10`），超出后按 FIFO 淘汰最早条目。 |

---

## 会话命令

在 `pi` 会话中使用 `/word-mask` 命令进行实时控制与调试：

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

## 注意事项

- **会话级作用域**：`TokenVault` 仅保存在内存中且每次初始化生成随机 `seed`。重启会话、跨会话恢复历史或执行 `/word-mask reset` 后，旧占位符将无法被还原。
- **容量上限**：当会话内去重后的敏感值数量超过 `maxVaultSize`（默认 `1000`）时，最早的映射会被淘汰并打印告警日志，被淘汰条目无法再还原。
- **白名单还原**：只有 `restoreTools` 中的工具参数会在执行前被还原，未在白名单中的工具（例如外部/MCP 工具）会收到打码后的占位符。

---

## 开发与测试

要求支持 `--experimental-strip-types` 的 Node.js 环境（如 Node.js 22.6+）：

```bash
npm test
```

### 目录结构

```text
.
├── index.ts                 # 扩展入口，导出 wordMaskExtension
├── config/word-mask.json    # 默认配置模板
├── src/
│   ├── rules.ts             # 内置正则规则 (BUILTIN_RULES) 与默认敏感词列表 (DEFAULT_TERMS)
│   ├── engine.ts            # TokenVault 与 MaskEngine 核心打码/还原引擎
│   └── word-mask.ts         # pi-coding-agent Hook 挂载与 /word-mask 命令注册
└── tests/
    ├── engine.test.ts       # 引擎与规则单元测试
    └── word-mask.test.ts    # 扩展 Hook 闭环集成测试
```
