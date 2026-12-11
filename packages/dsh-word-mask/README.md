# dsh-word-mask

面向 **DeepSeek Harness (`@deepseek-ai/dsh`)** 的文字打码 Cordis 插件 Bundle：在文本进入模型上下文、会话日志或发往 provider 前，自动将敏感词、密钥凭据、个人隐私信息与内网地址替换为会话级不透明占位符 `[MASK:<seed>:<seq>]`，并仅在白名单本地工具执行前还原真实值。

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

| 阶段 | DSH Hook / Waterfall | 行为 |
| --- | --- | --- |
| 用户输入 | `agent/pre-step` | 对进入步骤的用户消息打码，明文不落入会话日志 |
| 系统提示词 | `system-prompt/assemble` | 对装配后的 `sections[*].text`、`contexts`、`variables` 打码（保留元数据） |
| 白名单工具参数 | `tools/execute` | 仅当参数含占位符且命中白名单时，还原真实值后执行底层工具；其余透传 `next()` |
| 工具输出 | `tools/post-execute` | 对返回内容或替换值打码，严守 `PostToolDecision` 互斥约束 |
| 请求兜底 | `llm/stream` | 最后一道闸门扫描 `GenerateOptions`，支持 `mask`（重调度）/ `block` / `warn` |

## 配置说明

- 配置文件读取顺序：环境变量 `DSH_WORD_MASK_CONFIG` > `cordis.patch.yml` 中的 `config.configPath` > `~/.dsh/word-mask.json`。
- `cordis.patch.yml` 的 `config` 字段会以覆盖方式合并到配置文件之上，并在 `/word-mask reload` 后继续生效。
- 额外 DSH 配置项：
  - `restoreToolArgs`（默认 `true`）：设为 `false` 可关闭 `tools/execute` 参数自动还原，退化为只打码模式。
  - `llmGuardMode`（默认 `"mask"`）：`llm/stream` 遇到未打码敏感信息时的策略，可选 `"mask"`、`"block"`、`"warn"`。

配置模板见 [config/word-mask.json](config/word-mask.json)。

## 会话命令

- `/word-mask` 或 `/word-mask status`
- `/word-mask on` / `/word-mask off`
- `/word-mask reload`
- `/word-mask reset`
- `/word-mask rules`
- `/word-mask test <文本>`
