# pi-word-mask

面向 `pi-coding-agent` 的文字打码扩展：在文本进入模型上下文或发往模型服务商（provider）前，自动将敏感词、密钥凭据、个人隐私信息与内网地址替换为会话级不透明占位符 `[MASK:<seed>:<seq>]`，并仅在白名单本地工具执行前还原真实值。

## 安装与构建

在仓库根目录执行构建后，可直接使用本目录（`packages/pi-word-mask`）作为扩展包加载：

```bash
npm run build
```

- 编译产物入口：`dist/index.js`（自包含 `dist/core/*.js`）
- 源码入口：`index.ts`

## 配置说明

默认配置文件路径为 `~/.pi/agent/word-mask.json`，也可通过环境变量 `PI_WORD_MASK_CONFIG` 指定自定义路径。配置模板见 [config/word-mask.json](config/word-mask.json)。

## 会话命令

- `/word-mask` 或 `/word-mask status`：查看状态、生效规则数、字面词数、占位符数量及配置路径
- `/word-mask on` / `/word-mask off`：开启/关闭打码（当前会话）
- `/word-mask reload`：重新加载配置文件（保留当前会话已生成的占位符映射）
- `/word-mask reset`：清空占位符保管库
- `/word-mask rules`：列出内置与自定义规则启用状态
- `/word-mask test <文本>`：测试文本打码结果
