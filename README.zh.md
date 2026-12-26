# claude-code-wechat-webot

[English](./README.md) | 简体中文

面向 [WeChat WebOT](https://wechatwe.bot) 的独立第三方 **Claude Code Channels**（`--channels`）MCP 插件，基于公开的 `webot.stream.v1` WebSocket 协议构建。

> 官方文档：[https://docs.wechatwe.bot](https://docs.wechatwe.bot) · 使用指南：[docs/guide.zh.md](./docs/guide.zh.md)

## 核心特性

- 两步式 `webot.stream.v1` 连接（HTTP 换取一次性票据 + WebSocket 子协议升级）
- 收到微信私聊或 `@chatroom` 群聊消息时发出 `notifications/claude/channel`（支持群 `@` 触发与消息去重）
- **仅在** MCP 通知发出成功后发送 `ack`
- 提供 MCP 工具：`wechat_send_text`、`wechat_send_image`、`wechat_send_file`、`wechat_list_conversations`、`wechat_get_profile`
- 当发送返回 `202` / `QUEUED` / `MAY_HAVE_SENT` / `UNKNOWN` 时，始终使用**同一个 `operationId`** 进行幂等轮询查询
- 严格仅向 `stderr` 输出结构化日志并自动脱敏，确保 `stdout` 零杂音
- POSIX 平台强制配置文件权限 `0600`

## 环境要求

- Node.js `>= 22.0.0`
- WeChat WebOT 账号与 API Key（[https://wechatwe.bot](https://wechatwe.bot)）
- 支持 Channels 的 Claude Code（`claude --channels`）

## 安装

```bash
npm install -g claude-code-wechat-webot
```

或从源码构建：

```bash
npm install
npm run build
```

## 快速开始（`claude --channels`）

1. 配置凭据（以 `0600` 权限保存至 `~/.claude/channels/wechat-webot/config.json`）：

```bash
claude-code-wechat-webot setup \
  --base-url https://api.wechatwe.bot \
  --api-key "<your-api-key>" \
  --device-id "<device-id>" \
  --account-id "<account-id>"
```

如需连接本地 WeChat WebOT 客户端模式，请传入 `--base-url http://127.0.0.1:28781`。

2. 在 Claude Code（`~/.claude.json` 或 `.mcp.json`）中注册 MCP 服务：

```json
{
  "mcpServers": {
    "wechat-webot": {
      "command": "claude-code-wechat-webot",
      "args": ["serve"]
    }
  }
}
```

也可以通过环境变量传入凭据（`WEBOT_BASE_URL`、`WEBOT_API_KEY`、`WEBOT_DEVICE_ID`、`WEBOT_ACCOUNT_ID`、`WEBOT_CONSUMER_ID`、`WEBOT_GROUP_REQUIRE_MENTION`）。

3. 启用 Channels 启动 Claude Code：

```bash
claude --channels
```

## 许可证

MIT © 2026 Dalven Istari
