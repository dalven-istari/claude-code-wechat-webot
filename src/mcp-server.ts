import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type ServerCapabilities,
} from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { WebotConfig } from "./config.js";
import type { Logger } from "./logger.js";
import {
  CLIENT_VERSION,
  type ServerEventFrame,
} from "./protocol.js";
import type { WebotStreamClient } from "./stream-client.js";

export const CHANNEL_SERVER_NAME = "wechat-webot";
export const CHANNEL_NOTIFICATION_METHOD = "notifications/claude/channel";

const MAX_DEDUPE_ENTRIES = 4096;

export interface SelfProfileInfo {
  wxid?: string;
  nickname?: string;
  alias?: string;
}

export interface NormalizedInboundMessage {
  dedupeKey: string;
  chatId: string;
  chatType: "dm" | "group";
  senderId: string;
  senderName?: string;
  messageId?: string;
  serverId?: string;
  messageType: "text" | "image" | "voice" | "video" | "file" | "unknown";
  content: string;
  fileName?: string;
  mentions: string[];
  isMentioned: boolean;
  fromMe: boolean;
  timestamp?: string;
}

const SKIPPED_EVENT_TYPES = new Set([
  "CONTACT_UPDATED",
  "CONTACTS_UPDATED",
  "CHATROOM_UPDATED",
  "TYPING",
  "PRESENCE",
  "READ_RECEIPT",
  "HEARTBEAT",
  "SYSTEM",
]);

function asString(value: unknown): string | undefined {
  if (typeof value === "string" && value.trim().length > 0) return value;
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return undefined;
}

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    if (typeof item === "string" && item.trim().length > 0) {
      out.push(item.trim());
    } else if (item && typeof item === "object") {
      const rec = item as Record<string, unknown>;
      const id = asString(rec["wxid"]) ?? asString(rec["userId"]) ?? asString(rec["id"]);
      if (id) out.push(id);
    }
  }
  return out;
}

function normalizeMessageType(
  raw: unknown,
): NormalizedInboundMessage["messageType"] {
  if (typeof raw === "number") {
    switch (raw) {
      case 1:
        return "text";
      case 3:
        return "image";
      case 34:
        return "voice";
      case 43:
        return "video";
      case 49:
        return "file";
      default:
        return "unknown";
    }
  }
  if (typeof raw === "string") {
    const lower = raw.trim().toLowerCase();
    if (lower.includes("text")) return "text";
    if (lower.includes("image") || lower.includes("img") || lower.includes("photo")) return "image";
    if (lower.includes("voice") || lower.includes("audio")) return "voice";
    if (lower.includes("video")) return "video";
    if (lower.includes("file") || lower.includes("document") || lower.includes("app")) return "file";
  }
  return "unknown";
}

export function extractSelfProfileInfo(raw: unknown): SelfProfileInfo {
  if (!raw || typeof raw !== "object") return {};
  const rec = raw as Record<string, unknown>;
  const inner =
    rec["profile"] && typeof rec["profile"] === "object"
      ? (rec["profile"] as Record<string, unknown>)
      : rec;
  return {
    wxid:
      asString(inner["wxid"]) ??
      asString(inner["userName"]) ??
      asString(inner["username"]) ??
      asString(inner["id"]),
    nickname: asString(inner["nickname"]) ?? asString(inner["nickName"]) ?? asString(inner["name"]),
    alias: asString(inner["alias"]),
  };
}

function textMentionsSelf(text: string, self: SelfProfileInfo): boolean {
  const candidates = [self.nickname, self.alias, self.wxid].filter(
    (v): v is string => typeof v === "string" && v.trim().length > 0,
  );
  for (const name of candidates) {
    const needle = `@${name}`;
    let idx = text.indexOf(needle);
    while (idx !== -1) {
      const after = text[idx + needle.length];
      // WeChat commonly inserts U+2005 (four-per-em space) after @mentions.
      if (
        after === undefined ||
        after === " " ||
        after === "\u2005" ||
        after === "\t" ||
        after === "\n" ||
        after === "," ||
        after === "，" ||
        after === ":" ||
        after === "：" ||
        after === "!" ||
        after === "！" ||
        after === "?" ||
        after === "？"
      ) {
        return true;
      }
      idx = text.indexOf(needle, idx + needle.length);
    }
  }
  return false;
}

export function normalizeInboundMessages(
  frame: ServerEventFrame,
  self: SelfProfileInfo = {},
): NormalizedInboundMessage[] {
  const out: NormalizedInboundMessage[] = [];

  for (let i = 0; i < frame.events.length; i += 1) {
    const raw = frame.events[i];
    if (!raw || typeof raw !== "object") continue;
    const outer = raw as Record<string, unknown>;

    const eventType = (
      asString(outer["eventType"]) ??
      asString(outer["type"]) ??
      ""
    ).toUpperCase();
    if (eventType && SKIPPED_EVENT_TYPES.has(eventType)) {
      continue;
    }

    const msg =
      outer["message"] && typeof outer["message"] === "object"
        ? (outer["message"] as Record<string, unknown>)
        : outer["payload"] && typeof outer["payload"] === "object"
          ? (outer["payload"] as Record<string, unknown>)
          : outer;

    const senderId =
      asString(msg["senderId"]) ??
      asString(msg["fromUser"]) ??
      asString(msg["from"]) ??
      asString(msg["sender"]) ??
      asString(msg["authorId"]) ??
      "unknown";

    const toUser =
      asString(msg["toUser"]) ?? asString(msg["to"]) ?? asString(msg["recipientId"]);

    const explicitChatId =
      asString(msg["chatId"]) ??
      asString(msg["conversationId"]) ??
      asString(msg["peer"]) ??
      asString(msg["roomId"]) ??
      asString(msg["groupId"]);

    const chatId =
      explicitChatId ??
      (toUser?.endsWith("@chatroom")
        ? toUser
        : senderId.endsWith("@chatroom")
          ? senderId
          : senderId);

    const chatTypeRaw = asString(msg["chatType"])?.toLowerCase();
    const isGroup =
      msg["isGroup"] === true ||
      chatTypeRaw === "group" ||
      chatTypeRaw === "chatroom" ||
      chatId.endsWith("@chatroom");

    const direction = asString(msg["direction"])?.toUpperCase();
    const fromMe =
      msg["fromMe"] === true ||
      direction === "OUTBOUND" ||
      (self.wxid !== undefined && senderId === self.wxid);

    const messageId =
      asString(msg["messageId"]) ??
      asString(msg["msgId"]) ??
      asString(msg["newMsgId"]) ??
      asString(msg["serverId"]) ??
      asString(msg["id"]);

    const serverId =
      asString(msg["serverId"]) ?? asString(msg["msgId"]) ?? asString(msg["newMsgId"]);

    const messageType = normalizeMessageType(
      msg["msgType"] ?? msg["messageType"] ?? msg["kind"] ?? (typeof msg["text"] === "string" ? "text" : undefined),
    );

    const fileName =
      asString(msg["fileName"]) ?? asString(msg["filename"]) ?? asString(msg["title"]);

    const text =
      (typeof msg["text"] === "string" ? msg["text"] : undefined) ??
      (typeof msg["content"] === "string" ? msg["content"] : undefined) ??
      (typeof msg["body"] === "string" ? msg["body"] : undefined) ??
      "";

    let content = text;
    if (!content) {
      switch (messageType) {
        case "image":
          content = serverId ? `[Image serverId=${serverId}]` : "[Image]";
          break;
        case "voice":
          content = serverId ? `[Voice serverId=${serverId}]` : "[Voice]";
          break;
        case "video":
          content = serverId ? `[Video serverId=${serverId}]` : "[Video]";
          break;
        case "file":
          content = `[File${fileName ? ` name=${fileName}` : ""}${serverId ? ` serverId=${serverId}` : ""}]`;
          break;
        default:
          content = "[Empty message]";
          break;
      }
    }

    const mentions = [
      ...asStringArray(msg["mentions"]),
      ...asStringArray(msg["atList"]),
      ...asStringArray(msg["atUsers"]),
    ];

    const isMentioned =
      msg["isMentioned"] === true ||
      msg["mentionedMe"] === true ||
      msg["atMe"] === true ||
      mentions.includes("me") ||
      mentions.includes("self") ||
      (self.wxid !== undefined && mentions.includes(self.wxid)) ||
      textMentionsSelf(content, self);

    const timestamp =
      asString(msg["timestamp"]) ??
      asString(msg["createTime"]) ??
      asString(msg["createdAt"]);

    const senderName =
      asString(msg["senderName"]) ??
      asString(msg["fromUserName"]) ??
      asString(msg["senderNickname"]) ??
      asString(msg["authorName"]);

    const dedupeKey = messageId
      ? `${chatId}:${messageId}`
      : `${frame.deliveryId}:${String(frame.cursor)}:${i}`;

    out.push({
      dedupeKey,
      chatId,
      chatType: isGroup ? "group" : "dm",
      senderId,
      ...(senderName ? { senderName } : {}),
      ...(messageId ? { messageId } : {}),
      ...(serverId ? { serverId } : {}),
      messageType,
      content,
      ...(fileName ? { fileName } : {}),
      mentions,
      isMentioned,
      fromMe,
      ...(timestamp ? { timestamp } : {}),
    });
  }

  return out;
}

const SendTextArgsSchema = z.object({
  peer: z.string().min(1, "peer is required"),
  text: z.string().min(1, "text is required"),
  mentions: z.array(z.string().min(1)).optional(),
  operationId: z.string().min(1).optional(),
});

const SendImageArgsSchema = z
  .object({
    peer: z.string().min(1, "peer is required"),
    filePath: z.string().min(1).optional(),
    dataBase64: z.string().min(1).optional(),
    operationId: z.string().min(1).optional(),
  })
  .refine((v) => Boolean(v.filePath) !== Boolean(v.dataBase64), {
    message: "Provide exactly one of filePath or dataBase64",
  });

const SendFileArgsSchema = z
  .object({
    peer: z.string().min(1, "peer is required"),
    filePath: z.string().min(1).optional(),
    fileName: z.string().min(1).optional(),
    dataBase64: z.string().min(1).optional(),
    operationId: z.string().min(1).optional(),
  })
  .refine((v) => Boolean(v.filePath) || (Boolean(v.dataBase64) && Boolean(v.fileName)), {
    message: "Provide either filePath, or both dataBase64 and fileName",
  });

const ListConversationsArgsSchema = z
  .object({
    kind: z
      .enum(["conversations", "contacts", "chatrooms", "chatroom_members"])
      .default("conversations"),
    groupId: z.string().min(1).optional(),
    query: z.record(z.string()).optional(),
  })
  .refine((v) => v.kind !== "chatroom_members" || Boolean(v.groupId), {
    message: "groupId is required when kind is 'chatroom_members'",
  });

const TOOL_DEFINITIONS = [
  {
    name: "wechat_send_text",
    description:
      "Send a text message to a WeChat DM peer or @chatroom group. Returns operationId and state. If state is UNKNOWN or MAY_HAVE_SENT, do NOT retry with a new operationId.",
    inputSchema: {
      type: "object",
      properties: {
        peer: {
          type: "string",
          description: "Target WeChat peer ID (user wxid or <id>@chatroom).",
        },
        text: {
          type: "string",
          description: "Text content to send.",
        },
        mentions: {
          type: "array",
          items: { type: "string" },
          description: "Optional list of wxids to @mention in a group chat.",
        },
        operationId: {
          type: "string",
          description:
            "Optional idempotency operationId. Reuse the existing operationId only when intentionally checking or continuing the same send operation.",
        },
      },
      required: ["peer", "text"],
      additionalProperties: false,
    },
  },
  {
    name: "wechat_send_image",
    description:
      "Upload and send an image to a WeChat DM peer or @chatroom group. Provide either filePath or dataBase64. Returns operationId and state.",
    inputSchema: {
      type: "object",
      properties: {
        peer: { type: "string", description: "Target WeChat peer ID." },
        filePath: { type: "string", description: "Local path to the image file." },
        dataBase64: { type: "string", description: "Base64-encoded image bytes." },
        operationId: { type: "string", description: "Optional idempotency operationId." },
      },
      required: ["peer"],
      additionalProperties: false,
    },
  },
  {
    name: "wechat_send_file",
    description:
      "Upload (chunked with SHA-256 verification) and send a file to a WeChat DM peer or @chatroom group. Provide filePath, or both dataBase64 and fileName. Returns operationId and state.",
    inputSchema: {
      type: "object",
      properties: {
        peer: { type: "string", description: "Target WeChat peer ID." },
        filePath: { type: "string", description: "Local path to the file." },
        fileName: { type: "string", description: "Display file name (required with dataBase64)." },
        dataBase64: { type: "string", description: "Base64-encoded file bytes." },
        operationId: { type: "string", description: "Optional idempotency operationId." },
      },
      required: ["peer"],
      additionalProperties: false,
    },
  },
  {
    name: "wechat_list_conversations",
    description:
      "Query saved WeChat conversations, contacts, chatrooms, or members of a specific chatroom on the bound device.",
    inputSchema: {
      type: "object",
      properties: {
        kind: {
          type: "string",
          enum: ["conversations", "contacts", "chatrooms", "chatroom_members"],
          description: "List type to query (default: conversations).",
        },
        groupId: {
          type: "string",
          description: "Chatroom ID (required when kind is 'chatroom_members').",
        },
        query: {
          type: "object",
          additionalProperties: { type: "string" },
          description: "Optional query string parameters.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "wechat_get_profile",
    description:
      "Read the currently logged-in WeChat account profile on the bound device.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
] as const;

export interface CreateWechatMcpServerOptions {
  config: WebotConfig;
  streamClient: WebotStreamClient;
  logger: Logger;
}

export class WechatWebotMcpServer {
  readonly server: Server;
  private readonly config: WebotConfig;
  private readonly streamClient: WebotStreamClient;
  private readonly logger: Logger;
  private readonly seenKeys = new Set<string>();
  private selfProfile: SelfProfileInfo = {};

  constructor(options: CreateWechatMcpServerOptions) {
    this.config = options.config;
    this.streamClient = options.streamClient;
    this.logger = options.logger;

    const capabilities: ServerCapabilities = {
      experimental: {
        "claude/channel": {},
      },
      tools: {},
    };

    this.server = new Server(
      {
        name: CHANNEL_SERVER_NAME,
        version: CLIENT_VERSION,
      },
      {
        capabilities,
        instructions: [
          `WeChat WebOT channel connected via webot.stream.v1.`,
          `Inbound messages arrive as <channel source="${CHANNEL_SERVER_NAME}" chat_id="..." chat_type="dm|group" sender_id="..."> notifications.`,
          `Use wechat_send_text, wechat_send_image, or wechat_send_file to reply to chat_id.`,
          `If a send tool returns state "UNKNOWN" or "MAY_HAVE_SENT" (uncertain: true), do NOT automatically resend with a new operationId.`,
        ].join(" "),
      },
    );

    this.registerHandlers();
  }

  setSelfProfile(raw: unknown): void {
    this.selfProfile = extractSelfProfileInfo(raw);
    this.logger.debug("Updated cached WeChat self profile", {
      hasWxid: Boolean(this.selfProfile.wxid),
      hasNickname: Boolean(this.selfProfile.nickname),
    });
  }

  private rememberKey(key: string): boolean {
    if (this.seenKeys.has(key)) return false;
    this.seenKeys.add(key);
    if (this.seenKeys.size > MAX_DEDUPE_ENTRIES) {
      const oldest = this.seenKeys.values().next().value;
      if (oldest !== undefined) {
        this.seenKeys.delete(oldest);
      }
    }
    return true;
  }

  async handleEventFrame(frame: ServerEventFrame): Promise<void> {
    const messages = normalizeInboundMessages(frame, this.selfProfile);
    for (const msg of messages) {
      if (msg.fromMe) {
        this.logger.debug("Skipping outbound/self message", {
          chatId: msg.chatId,
          messageId: msg.messageId,
        });
        continue;
      }

      if (!this.rememberKey(msg.dedupeKey)) {
        this.logger.debug("Skipping duplicate inbound message", {
          dedupeKey: msg.dedupeKey,
        });
        continue;
      }

      if (
        msg.chatType === "group" &&
        this.config.groupRequireMention &&
        !msg.isMentioned
      ) {
        this.logger.debug("Skipping group message without @mention", {
          chatId: msg.chatId,
          senderId: msg.senderId,
          messageId: msg.messageId,
        });
        continue;
      }

      // Meta keys strictly match ^[A-Za-z0-9_]+$ for Claude Code Channels XML tags.
      const meta: Record<string, string> = {
        chat_id: msg.chatId,
        chat_type: msg.chatType,
        sender_id: msg.senderId,
        message_type: msg.messageType,
        delivery_id: frame.deliveryId,
        cursor: String(frame.cursor),
      };
      if (msg.senderName) meta["sender_name"] = msg.senderName;
      if (msg.messageId) meta["message_id"] = msg.messageId;
      if (msg.serverId) meta["server_id"] = msg.serverId;
      if (msg.chatType === "group") meta["mentioned"] = String(msg.isMentioned);
      if (msg.timestamp) meta["timestamp"] = msg.timestamp;

      // Cast required because MCP SDK Server's default notification union only lists standard methods.
      await this.server.notification({
        method: CHANNEL_NOTIFICATION_METHOD,
        params: {
          content: msg.content,
          meta,
        },
      } as Parameters<Server["notification"]>[0]);
    }
  }

  private registerHandlers(): void {
    this.server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: TOOL_DEFINITIONS.map((t) => ({ ...t })),
    }));

    this.server.setRequestHandler(CallToolRequestSchema, async (request) => {
      const toolName = request.params.name;
      const args = request.params.arguments ?? {};

      try {
        switch (toolName) {
          case "wechat_send_text": {
            const parsed = SendTextArgsSchema.parse(args);
            const result = await this.streamClient.sendText(parsed.peer, parsed.text, {
              mentions: parsed.mentions,
              operationId: parsed.operationId,
            });
            return this.jsonResult(result);
          }
          case "wechat_send_image": {
            const parsed = SendImageArgsSchema.parse(args);
            const result = await this.streamClient.sendImage(parsed.peer, {
              filePath: parsed.filePath,
              dataBase64: parsed.dataBase64,
              operationId: parsed.operationId,
            });
            return this.jsonResult(result);
          }
          case "wechat_send_file": {
            const parsed = SendFileArgsSchema.parse(args);
            const result = await this.streamClient.sendFile(parsed.peer, {
              filePath: parsed.filePath,
              fileName: parsed.fileName,
              dataBase64: parsed.dataBase64,
              operationId: parsed.operationId,
            });
            return this.jsonResult(result);
          }
          case "wechat_list_conversations": {
            const parsed = ListConversationsArgsSchema.parse(args);
            let data: unknown;
            switch (parsed.kind) {
              case "conversations":
                data = await this.streamClient.querySavedConversations(parsed.query);
                break;
              case "contacts":
                data = await this.streamClient.querySavedContacts(parsed.query);
                break;
              case "chatrooms":
                data = await this.streamClient.querySavedChatRooms(parsed.query);
                break;
              case "chatroom_members":
                data = await this.streamClient.querySavedChatRoomMembers(
                  parsed.groupId!,
                  parsed.query,
                );
                break;
            }
            return this.jsonResult({ kind: parsed.kind, data });
          }
          case "wechat_get_profile": {
            const profile = await this.streamClient.readSelfProfile();
            this.setSelfProfile(profile);
            return this.jsonResult({ profile });
          }
          default:
            return {
              isError: true,
              content: [
                {
                  type: "text",
                  text: JSON.stringify({ error: `Unknown tool: ${toolName}` }),
                },
              ],
            };
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        this.logger.error("MCP tool execution failed", {
          toolName,
          error: message,
        });
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: JSON.stringify({ error: message }),
            },
          ],
        };
      }
    });
  }

  private jsonResult(payload: unknown) {
    return {
      content: [
        {
          type: "text" as const,
          text: JSON.stringify(payload, null, 2),
        },
      ],
    };
  }

  async connectStdio(): Promise<void> {
    const transport = new StdioServerTransport();
    await this.server.connect(transport);
  }
}
