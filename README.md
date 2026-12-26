# claude-code-wechat-webot

Standalone third-party **Claude Code Channels** (`--channels`) MCP plugin for [WeChat WebOT](https://wechatwe.bot), built on the public `webot.stream.v1` WebSocket protocol.

> Documentation: [https://docs.wechatwe.bot](https://docs.wechatwe.bot) · Guide: [docs/guide.md](./docs/guide.md)

## Features

- Two-step `webot.stream.v1` connection (HTTP ticket exchange + WebSocket subprotocol upgrade)
- Emits `notifications/claude/channel` for inbound WeChat DMs and `@chatroom` messages (with `@mention` gating and deduplication)
- Sends `ack` **only after** the MCP notification has been emitted
- Exposes MCP tools: `wechat_send_text`, `wechat_send_image`, `wechat_send_file`, `wechat_list_conversations`, `wechat_get_profile`
- Idempotent send polling with the **same `operationId`** when a send returns `202` / `QUEUED` / `MAY_HAVE_SENT` / `UNKNOWN`
- Strict stderr-only structured logging with automatic secret redaction (zero stdout noise)
- POSIX `0600` config enforcement

## Requirements

- Node.js `>= 22.0.0`
- A WeChat WebOT account & API key ([https://wechatwe.bot](https://wechatwe.bot))
- Claude Code with Channels support (`claude --channels`)

## Installation

```bash
npm install -g claude-code-wechat-webot
```

Or build from source:

```bash
npm install
npm run build
```

## Quick Start (`claude --channels`)

1. Configure your credentials (saved with mode `0600` at `~/.claude/channels/wechat-webot/config.json`):

```bash
claude-code-wechat-webot setup \
  --base-url https://api.wechatwe.bot \
  --api-key "<your-api-key>" \
  --device-id "<device-id>" \
  --account-id "<account-id>"
```

For local WeChat WebOT client mode, pass `--base-url http://127.0.0.1:28781`.

2. Register the MCP server in Claude Code (`~/.claude.json` or `.mcp.json`):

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

Or pass credentials via environment variables (`WEBOT_BASE_URL`, `WEBOT_API_KEY`, `WEBOT_DEVICE_ID`, `WEBOT_ACCOUNT_ID`, `WEBOT_CONSUMER_ID`, `WEBOT_GROUP_REQUIRE_MENTION`).

3. Launch Claude Code with Channels enabled:

```bash
claude --channels
```

---

## 中文说明

`claude-code-wechat-webot` 是面向 [WeChat WebOT](https://wechatwe.bot) 的独立第三方 **Claude Code Channels**（`--channels`）MCP 插件，基于公开的 `webot.stream.v1` 协议实现。

### 核心能力

- 两步式 `webot.stream.v1` 连接（HTTP POST 换取一次性票据 + WebSocket 子协议升级）
- 收到私聊或 `@chatroom` 群聊消息时发出 `notifications/claude/channel`（支持群 `@` 触发与消息去重）
- 仅在 MCP 通知发出成功后发送 `ack`
- 提供工具：`wechat_send_text`、`wechat_send_image`、`wechat_send_file`、`wechat_list_conversations`、`wechat_get_profile`
- 发送状态为 `202` / `QUEUED` / `MAY_HAVE_SENT` / `UNKNOWN` 时始终使用**同一个 `operationId`** 轮询查询，绝不重复生成新 `operationId` 重发
- 所有日志严格输出到 `stderr` 并自动脱敏，确保 stdio JSON-RPC 帧纯净
- POSIX 平台强制配置文件权限 `0600`

### 快速开始

```bash
# 1. 写入 0600 权限配置文件（云端默认 https://api.wechatwe.bot，本地可传 http://127.0.0.1:28781）
claude-code-wechat-webot setup \
  --base-url https://api.wechatwe.bot \
  --api-key "<your-api-key>" \
  --device-id "<device-id>" \
  --account-id "<account-id>"

# 2. 在 Claude Code MCP 配置中注册 wechat-webot 服务后启动：
claude --channels
```

更多说明请参阅 [docs/guide.md](./docs/guide.md) 与官方公开文档 [https://docs.wechatwe.bot](https://docs.wechatwe.bot)。

## License

MIT © 2026 Dalven Istari
