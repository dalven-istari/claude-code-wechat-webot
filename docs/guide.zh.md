# WeChat WebOT Claude Code Channels 使用指南

[English](./guide.md) | 简体中文 · [返回 README](../README.zh.md)

本指南说明如何使用 `claude-code-wechat-webot` 将 **Claude Code**（`claude --channels`）接入 [WeChat WebOT](https://wechatwe.bot)。完整的平台文档与 API 参考请参阅 [https://docs.wechatwe.bot](https://docs.wechatwe.bot)。

## 云端与本地模式

| 模式 | `WEBOT_BASE_URL` | 说明 |
| :--- | :--- | :--- |
| 云端 | `https://api.wechatwe.bot` | 默认模式。通过 HTTPS + WSS 连接。 |
| 本地 | `http://127.0.0.1:28781` | 通过 HTTP + WS 直连本地 WeChat WebOT OpenAPI 端点。 |

## 配置项

可通过环境变量或 `~/.claude/channels/wechat-webot/config.json` 提供配置：

| 环境变量 | JSON 键 | 默认值 | 说明 |
| :--- | :--- | :--- | :--- |
| `WEBOT_BASE_URL` | `baseUrl` | `https://api.wechatwe.bot` | 公开云端或本地 OpenAPI 基础地址。 |
| `WEBOT_API_KEY` | `apiKey` | *（必填）* | 用于换取票据的 Bearer API Key。 |
| `WEBOT_DEVICE_ID` | `deviceId` | *（必填）* | 绑定的虚拟设备 `deviceId`。 |
| `WEBOT_ACCOUNT_ID` | `accountId` | *（必填）* | 微信账号 `accountId`。 |
| `WEBOT_CONSUMER_ID` | `consumerId` | 自动生成 | 16–64 位字符，需匹配 `^[A-Za-z0-9_-]{16,64}$`。 |
| `WEBOT_GROUP_REQUIRE_MENTION` | `groupRequireMention` | `true` | 为 `true` 时，群聊（`@chatroom`）仅在被 `@` 提及后发出通知。 |
| `WEBOT_LOG_LEVEL` | *（仅环境变量）* | `info` | 可选 `debug`、`info`、`warn`、`error` 或 `silent`。所有日志均输出至 `stderr`。 |

在 POSIX 系统上，`config.json` **必须**为 `0600` 权限（同组与其他用户均不可读/不可写）。运行 `claude-code-wechat-webot setup` 会以 `0700` 权限创建目录并以 `0600` 权限写入配置文件。

## 私聊与群聊规则

- **私聊（DM）**：始终以 `notifications/claude/channel` 发出，并携带 `meta.chat_type = "dm"`。
- **群聊（`@chatroom`）**：
  - 当 `groupRequireMention` 为 `true`（默认）时，仅在机器人账号被 `@` 提及时发出通知（支持通过结构化 `mentions`/`atList` 元数据、显式 `isMentioned` 标记或文本中的 `@昵称` / `@微信号` / `@wxid` 匹配）。
  - 未提及的群消息会干净跳过，并照常发送 `ack` 以推进流游标。
- **自身消息与去重**：自动跳过自身发出的消息，并通过有界内存去重窗口防止重投帧产生重复通知。

## 媒体处理

- **发送图片（`wechat_send_image`）**：传入 `filePath` 或 `dataBase64`。通过 `uploadImageAssetOnDevice` 上传、经 `sendImageOnDevice` 发送，并轮询 `readImageOperationOnDevice`。
- **发送文件（`wechat_send_file`）**：传入 `filePath`，或同时传入 `dataBase64` 与 `fileName`。计算 SHA-256 后依次执行 `beginFileAssetOnDevice` → 分片 `appendFileAssetChunkOnDevice` → `completeFileAssetOnDevice` → `sendFileOnDevice`，并轮询 `readFileOperationOnDevice`。
- **入站媒体下载**：`WebotStreamClient` 支持 `downloadChatImage`、`downloadChatVoice`、`downloadChatVideo` 与 `downloadChatFile`，底层调用 `downloadChat*FileOnDevice`（`bodyBase64`）。

## MCP 工具

- `wechat_send_text` — 发送文本消息（参数：`peer`、`text`，可选 `mentions`、`operationId`）。
- `wechat_send_image` — 上传并发送图片。
- `wechat_send_file` — 分片上传并发送文件。
- `wechat_list_conversations` — 查询 `conversations`、`contacts`、`chatrooms` 或 `chatroom_members`（需传入 `groupId`）。
- `wechat_get_profile` — 读取当前微信账号资料（`readWechatSelfProfileOnDevice`）。

## 故障排查

### `401` Unauthorized
- 检查 `apiKey` 是否有效且未被吊销。
- 确认插件已停止重连（`401` 属于不可重试错误）。

### `403` Forbidden
- 检查 `apiKey` 是否具备所配置 `deviceId` 与 `accountId` 的访问权限。
- 确认 `baseUrl` 配置正确（`https://api.wechatwe.bot` 或 `http://127.0.0.1:28781`）。

### `409` `StreamConsumerOccupied`
- 已有另一条活跃连接正在占用相同的 `consumerId`。
- 插件会主动停止重连，以避免与当前活跃消费者争抢连接。
- 关闭另一个进程，或生成/配置不同的 `consumerId`（16–64 位字符，匹配 `^[A-Za-z0-9_-]{16,64}$`）。

### 发送结果为 `UNKNOWN` / `MAY_HAVE_SENT`
- 当发送 RPC 返回 `202`、`QUEUED`、`MAY_HAVE_SENT`、`UNKNOWN` 或超时时，插件会使用**完全相同的 `operationId`** 轮询 `readTextOperationOnDevice` / `readImageOperationOnDevice` / `readFileOperationOnDevice`。
- 收到 `UNKNOWN` 结果后**切勿**盲目使用新的 `operationId` 重发，因为消息可能已经送达。请先查看会话历史记录，或使用返回的 `operationId` 继续轮询查询。
