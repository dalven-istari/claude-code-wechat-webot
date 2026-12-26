import { z } from "zod";

export const STREAM_PROTOCOL = "webot.stream.v1";
export const CLIENT_NAME = "claude-code-wechat-webot";
export const CLIENT_VERSION = "0.1.0";

export const TicketExchangeResponseSchema = z.object({
  endpoint: z.string().min(1),
  ticket: z.string().min(1),
  ticketId: z.string().min(1),
  expiresIn: z.number().positive(),
  heartbeatSeconds: z.number().positive(),
  protocol: z.literal(STREAM_PROTOCOL),
});

export type TicketExchangeResponse = z.infer<
  typeof TicketExchangeResponseSchema
>;

export const ServerHelloFrameSchema = z.object({
  version: z.literal(1),
  type: z.literal("hello"),
  connectionId: z.string().min(1),
  deviceId: z.string().min(1),
  accountId: z.string().min(1),
  consumerId: z.string().min(1),
  cursor: z.union([z.string(), z.number()]).nullable().optional(),
  headCursor: z.union([z.string(), z.number()]).nullable().optional(),
  heartbeatSeconds: z.number().positive(),
  maxInFlightEvents: z.number().int().positive(),
  maxFrameBytes: z.number().int().positive(),
});

export const ServerEventFrameSchema = z.object({
  version: z.literal(1),
  type: z.literal("event"),
  connectionId: z.string().min(1),
  deliveryId: z.string().min(1),
  cursor: z.union([z.string(), z.number()]),
  streamKind: z.string().min(1),
  events: z.array(z.unknown()),
});

export const ServerAckedFrameSchema = z.object({
  version: z.literal(1),
  type: z.literal("acked"),
  connectionId: z.string().min(1),
  deliveryId: z.string().min(1),
  cursor: z.union([z.string(), z.number()]),
});

export const ServerPingPongFrameSchema = z.object({
  version: z.literal(1),
  type: z.union([z.literal("ping"), z.literal("pong")]),
  connectionId: z.string().min(1),
  timestamp: z.union([z.string(), z.number()]),
});

export const ServerResponseHeadersSchema = z
  .object({
    contentType: z.string().optional(),
    etag: z.string().optional(),
    xRequestId: z.string().optional(),
    location: z.string().optional(),
  })
  .passthrough();

export const ServerResponseFrameSchema = z.object({
  version: z.literal(1),
  type: z.literal("response"),
  requestId: z.string().min(1),
  operationId: z.string().min(1),
  status: z.number().int(),
  headers: ServerResponseHeadersSchema.default({}),
  body: z.unknown().optional(),
  bodyBase64: z.string().optional(),
});

export const ServerErrorFrameSchema = z.object({
  version: z.literal(1),
  type: z.literal("error"),
  code: z.string().min(1),
  status: z.number().int(),
  title: z.string(),
  retryable: z.boolean(),
  requestId: z.string().optional(),
  detail: z.string().optional(),
});

export const ServerCloseFrameSchema = z.object({
  version: z.literal(1),
  type: z.literal("close"),
  code: z.union([z.string(), z.number()]),
  reason: z.string(),
  retryable: z.boolean(),
  retryAfterMs: z.number().nonnegative().optional(),
});

export const ServerFrameSchema = z.discriminatedUnion("type", [
  ServerHelloFrameSchema,
  ServerEventFrameSchema,
  ServerAckedFrameSchema,
  ServerPingPongFrameSchema.extend({ type: z.literal("ping") }),
  ServerPingPongFrameSchema.extend({ type: z.literal("pong") }),
  ServerResponseFrameSchema,
  ServerErrorFrameSchema,
  ServerCloseFrameSchema,
]);

export type ServerHelloFrame = z.infer<typeof ServerHelloFrameSchema>;
export type ServerEventFrame = z.infer<typeof ServerEventFrameSchema>;
export type ServerAckedFrame = z.infer<typeof ServerAckedFrameSchema>;
export type ServerResponseFrame = z.infer<typeof ServerResponseFrameSchema>;
export type ServerErrorFrame = z.infer<typeof ServerErrorFrameSchema>;
export type ServerCloseFrame = z.infer<typeof ServerCloseFrameSchema>;
export type ServerFrame = z.infer<typeof ServerFrameSchema>;

export interface ClientAckFrame {
  version: 1;
  type: "ack";
  connectionId: string;
  deliveryId: string;
  cursor: string | number;
}

export interface ClientPingPongFrame {
  version: 1;
  type: "ping" | "pong";
  connectionId: string;
  timestamp: number;
}

export interface ClientRequestHeaders {
  contentType?: string;
  ifMatch?: string;
}

export interface ClientRequestFrame {
  version: 1;
  type: "request";
  requestId: string;
  operationId: string;
  path: Record<string, string>;
  query: Record<string, string>;
  headers: ClientRequestHeaders;
  body?: unknown;
}

export type RpcOperationId =
  | "readWechatSelfProfileOnDevice"
  | "sendTextOnceOnDevice"
  | "readTextOperationOnDevice"
  | "uploadImageAssetOnDevice"
  | "sendImageOnDevice"
  | "readImageOperationOnDevice"
  | "beginFileAssetOnDevice"
  | "appendFileAssetChunkOnDevice"
  | "completeFileAssetOnDevice"
  | "sendFileOnDevice"
  | "readFileOperationOnDevice"
  | "downloadChatImageFileOnDevice"
  | "downloadChatVoiceFileOnDevice"
  | "downloadChatVideoFileOnDevice"
  | "downloadChatFileFileOnDevice"
  | "querySavedConversationsOnDevice"
  | "querySavedContactsOnDevice"
  | "querySavedChatRoomsOnDevice"
  | "querySavedChatRoomMembersOnDevice";

export type SendOperationState =
  | "QUEUED"
  | "SENDING"
  | "SENT"
  | "SUCCEEDED"
  | "DELIVERED"
  | "MAY_HAVE_SENT"
  | "UNKNOWN"
  | "FAILED"
  | "CANCELLED"
  | "REJECTED"
  | (string & {});

export interface SendOperationResult {
  operationId: string;
  state: SendOperationState;
  uncertain: boolean;
  mediaId?: string;
  raw?: unknown;
  note?: string;
}

export interface DownloadedMediaResult {
  serverId: string;
  mediaKind: "image" | "voice" | "video" | "file";
  contentType?: string;
  etag?: string;
  data: Buffer;
}

export class FatalStreamError extends Error {
  readonly status?: number;
  readonly code: string;
  readonly retryable = false;

  constructor(message: string, opts?: { status?: number; code?: string }) {
    super(message);
    this.name = "FatalStreamError";
    this.status = opts?.status;
    this.code = opts?.code ?? "FatalStreamError";
  }
}

export class StreamRpcError extends Error {
  readonly code: string;
  readonly status: number;
  readonly title: string;
  readonly retryable: boolean;
  readonly detail?: string;

  constructor(params: {
    code: string;
    status: number;
    title: string;
    retryable: boolean;
    detail?: string;
  }) {
    const suffix = params.detail ? `: ${params.detail}` : "";
    super(`${params.title} (${params.status} ${params.code})${suffix}`);
    this.name = "StreamRpcError";
    this.code = params.code;
    this.status = params.status;
    this.title = params.title;
    this.retryable = params.retryable;
    this.detail = params.detail;
  }
}

export function isFatalHttpStatus(status: number): boolean {
  return status >= 400 && status < 500 && status !== 408 && status !== 429;
}

export function isTerminalSendState(state: string): boolean {
  const upper = state.toUpperCase();
  return (
    upper === "SENT" ||
    upper === "SUCCEEDED" ||
    upper === "DELIVERED" ||
    upper === "FAILED" ||
    upper === "CANCELLED" ||
    upper === "REJECTED"
  );
}

export function isUncertainSendState(state: string): boolean {
  const upper = state.toUpperCase();
  return upper === "UNKNOWN" || upper === "MAY_HAVE_SENT" || upper === "QUEUED" || upper === "SENDING";
}
