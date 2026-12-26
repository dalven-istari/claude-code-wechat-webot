# WeChat WebOT Claude Code Channels Guide

English | [简体中文](./guide.zh.md) · [Back to README](../README.md)

This guide explains how to connect **Claude Code** (`claude --channels`) to [WeChat WebOT](https://wechatwe.bot) using `claude-code-wechat-webot`. For full platform documentation and API references, see [https://docs.wechatwe.bot](https://docs.wechatwe.bot).

## Cloud & Local Modes

| Mode | `WEBOT_BASE_URL` | Notes |
| :--- | :--- | :--- |
| Cloud | `https://api.wechatwe.bot` | Default. Connects over HTTPS + WSS. |
| Local | `http://127.0.0.1:28781` | Connects directly to a local WeChat WebOT OpenAPI endpoint over HTTP + WS. |

## Configuration

Configuration can be supplied via environment variables or `~/.claude/channels/wechat-webot/config.json`:

| Env Var | JSON Key | Default | Description |
| :--- | :--- | :--- | :--- |
| `WEBOT_BASE_URL` | `baseUrl` | `https://api.wechatwe.bot` | Public Cloud or Local OpenAPI base URL. |
| `WEBOT_API_KEY` | `apiKey` | *(required)* | Bearer API key for ticket exchange. |
| `WEBOT_DEVICE_ID` | `deviceId` | *(required)* | Bound virtual `deviceId`. |
| `WEBOT_ACCOUNT_ID` | `accountId` | *(required)* | WeChat `accountId`. |
| `WEBOT_CONSUMER_ID` | `consumerId` | Auto-generated | 16–64 chars matching `^[A-Za-z0-9_-]{16,64}$`. |
| `WEBOT_GROUP_REQUIRE_MENTION` | `groupRequireMention` | `true` | Only emit group (`@chatroom`) notifications when `@mentioned`. |
| `WEBOT_LOG_LEVEL` | *(env only)* | `info` | `debug`, `info`, `warn`, `error`, or `silent`. All logs go to `stderr`. |

On POSIX systems, `config.json` **must** have mode `0600` (not readable/writable by group or others). Running `claude-code-wechat-webot setup` creates the directory with mode `0700` and writes the file with mode `0600`.

## Direct Messages & Group Rules

- **Direct messages (DM)**: Always emitted as `notifications/claude/channel` with `meta.chat_type = "dm"`.
- **Group chats (`@chatroom`)**:
  - When `groupRequireMention` is `true` (default), messages are emitted only when the bot account is `@mentioned` (matched via structured `mentions`/`atList` metadata, explicit `isMentioned` flags, or `@nickname` / `@alias` / `@wxid` in text).
  - Unmentioned group messages are skipped cleanly and still acknowledged so the stream cursor advances.
- **Self messages & deduplication**: Outbound/self messages are skipped, and a bounded in-memory deduplication window prevents redelivered frames from producing duplicate notifications.

## Media Handling

- **Sending images (`wechat_send_image`)**: Supply either `filePath` or `dataBase64`. Uploads via `uploadImageAssetOnDevice`, sends via `sendImageOnDevice`, and polls `readImageOperationOnDevice`.
- **Sending files (`wechat_send_file`)**: Supply either `filePath` or `dataBase64` + `fileName`. Computes SHA-256 and runs `beginFileAssetOnDevice` → chunked `appendFileAssetChunkOnDevice` → `completeFileAssetOnDevice` → `sendFileOnDevice`, polling `readFileOperationOnDevice`.
- **Inbound media download**: `WebotStreamClient` supports `downloadChatImage`, `downloadChatVoice`, `downloadChatVideo`, and `downloadChatFile` using `downloadChat*FileOnDevice` (`bodyBase64`).

## MCP Tools

- `wechat_send_text` — Send a text message (`peer`, `text`, optional `mentions`, optional `operationId`).
- `wechat_send_image` — Upload and send an image.
- `wechat_send_file` — Chunk-upload and send a file.
- `wechat_list_conversations` — Query `conversations`, `contacts`, `chatrooms`, or `chatroom_members` (requires `groupId`).
- `wechat_get_profile` — Read the current WeChat account profile (`readWechatSelfProfileOnDevice`).

## Troubleshooting

### `401` Unauthorized
- Verify `apiKey` is valid and has not been revoked.
- Ensure the plugin stops reconnecting (401 is treated as non-retryable).

### `403` Forbidden
- Verify the `apiKey` has permission for the configured `deviceId` and `accountId`.
- Confirm you are pointing at the correct `baseUrl` (`https://api.wechatwe.bot` vs `http://127.0.0.1:28781`).

### `409` `StreamConsumerOccupied`
- Another active connection is already using the same `consumerId`.
- The plugin intentionally stops reconnecting to avoid fighting the active consumer.
- Close the other process or generate/configure a distinct `consumerId` (16–64 chars matching `^[A-Za-z0-9_-]{16,64}$`).

### `UNKNOWN` / `MAY_HAVE_SENT` Send Outcome
- When a send RPC returns `202`, `QUEUED`, `MAY_HAVE_SENT`, `UNKNOWN`, or times out, the plugin polls `readTextOperationOnDevice` / `readImageOperationOnDevice` / `readFileOperationOnDevice` using the **exact same `operationId`**.
- **Never** blindly resend with a new `operationId` after an `UNKNOWN` outcome, as the message may already have been delivered. Check conversation history or re-poll with the returned `operationId`.
