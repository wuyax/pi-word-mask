# dsh-word-mask

面向 **DeepSeek Harness (`@deepseek-ai/dsh`)** 的 **provider-only** 文字打码 Cordis 插件 Bundle：只保证发往模型服务商（provider）的请求中不出现明文；用户输入、系统提示词与历史消息在会话日志、UI 与模型上下文中允许保留明文，以便用户和模型正常阅读、推理和编辑（工具输出仍可按 `mask.toolResults` 打码）。

插件会把敏感词、密钥凭据、个人隐私信息与内网地址替换为不透明占位符 `[MASK:<seed>:<seq>]`，并在 provider 返回的 tool-call 参数中，仅对白名单本地工具把占位符还原成真实值。

## 构建与安装

先在仓库根目录构建自包含产物：

```bash
npm run build
```

然后通过 `dsh plugin` 将本目录作为本地 Bundle 添加到目标 profile：

```bash
dsh plugin --profile web add ./packages/dsh-word-mask
```

## 工作原理

```text
用户输入 / 系统提示词 / 历史消息 / 工具输出
  --[llm/stream: mask]--> provider（唯一强制闸门）

provider 返回的 tool-call 参数
  --[llm/stream: restore]--> 白名单本地工具（真实参数）

本地工具输出
  --[tools/post-execute: mask]--> 模型上下文（可选纵深防御）
```

| 阶段 | DSH Hook / Waterfall | 行为 |
| --- | --- | --- |
| 请求兜底 | `llm/stream` | 扫描 `GenerateOptions` 的 `system`、`messages`、`tools`、`toolHistory`、`stop`，命中即重新调度 masked 请求 |
| 工具参数还原 | `llm/stream` 响应流 | 只对 `tool-call` 的 `block-end` 块、且仅对 `restoreTools` 白名单工具还原占位符 |
| 工具输出 | `tools/post-execute` | 对返回内容或替换值打码，严守 `PostToolDecision` 互斥约束；关闭后 provider 仍由 `llm/stream` 兜底 |

## 配置说明

- 配置文件读取顺序：环境变量 `DSH_WORD_MASK_CONFIG` > `cordis.patch.yml` 中的 `config.configPath` > `~/.dsh/word-mask.json`。
- `cordis.patch.yml` 的 `config` 字段会以覆盖方式合并到配置文件之上，并在 `/word-mask reload` 后继续生效。
- DSH 相关配置项：
  - `llmGuardMode`（默认 `"mask"`）：
    - `"mask"`：打码后重新调度请求；
    - `"block"`：发现未打码内容时返回合法的 `finish(error)`，不调用 provider；
    - `"warn"`：打码后放行，并记录一条警告。**`warn` 不再发送明文。**
  - `restoreTools`（默认包含 `bash`、`read`、`write`、`edit` 等本地工具）：允许在响应流中还原 tool-call 参数的工具白名单。
  - `restoreToolArgs`（默认 `true`）：设为 `false` 可关闭响应流参数还原。
  - `mask.toolResults`（默认 `true`）：是否对本地工具输出打码；只影响模型上下文，不影响 provider 闸门。
  - `mask.payload`：在 DSH 中固定生效；即使配置为 `false`，`llm/stream` 仍会强制打码，避免配置失误外泄。
  - `mask.input` / `mask.systemPrompt` / `mask.context`：仅为兼容共享配置保留，DSH 插件不再使用。

配置模板见 [config/word-mask.json](config/word-mask.json)。

## 已知边界

- **会话日志、UI、模型上下文不保证打码。** 这是 provider-only 设计的取舍；除了 provider 闸门，只有 `tools/post-execute` 会额外遮盖工具输出。
- **不在 `tools/execute` 改写参数。** 当前 DSH 的 `tools/execute` 只允许 wrapper 修改 `exec.signal`，不提供 `definition`；因此参数还原放在 `llm/stream` 的响应流里。
- **非白名单工具不会还原占位符。** 例如 MCP / Web 工具收到的是占位符，而不是真实值。
- **`bash` 等可执行工具本身仍可能外传数据。** 如果 `restoreTools` 包含 `bash`，被还原的真实值可以进入 shell 命令；需要严格防外泄时请移除 `bash` 或配合网络/沙箱限制。
- **未知的 provider 扩展字段不会被扫描。** 插件覆盖 DSH `GenerateOptions` 的已知内容字段；自定义 adapter 额外塞入的字段不在保证范围内。
- **`/word-mask off` 会关闭闸门。** 这是显式的用户操作，关闭后 provider 会收到明文。
- 占位符保管库是进程级、有上限的；跨会话并发或超过 `maxVaultSize` 后，旧占位符可能无法还原。

## 会话命令

- `/word-mask` 或 `/word-mask status`
- `/word-mask on` / `/word-mask off`
- `/word-mask reload`
- `/word-mask reset`
- `/word-mask rules`
- `/word-mask test <文本>`
