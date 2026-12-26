# claude-code-wechat-webot

English | [简体中文](./README.zh.md)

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

## License

MIT © 2026 Dalven Istari
