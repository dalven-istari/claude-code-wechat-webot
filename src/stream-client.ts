import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import path from "node:path";
import WebSocket from "ws";
import type { WebotConfig } from "./config.js";
import type { Logger } from "./logger.js";
import {
  CLIENT_NAME,
  CLIENT_VERSION,
  FatalStreamError,
  STREAM_PROTOCOL,
  ServerFrameSchema,
  StreamRpcError,
  TicketExchangeResponseSchema,
  isFatalHttpStatus,
  isTerminalSendState,
  isUncertainSendState,
  type ClientAckFrame,
  type ClientPingPongFrame,
  type ClientRequestFrame,
  type DownloadedMediaResult,
  type RpcOperationId,
  type SendOperationResult,
  type SendOperationState,
  type ServerAckedFrame,
  type ServerEventFrame,
  type ServerHelloFrame,
  type ServerResponseFrame,
  type TicketExchangeResponse,
} from "./protocol.js";

const DEFAULT_RPC_TIMEOUT_MS = 15_000;
const DEFAULT_POLL_INTERVAL_MS = 250;
const DEFAULT_MAX_POLL_ATTEMPTS = 12;
const DEFAULT_BACKOFF_BASE_MS = 500;
const DEFAULT_BACKOFF_MAX_MS = 30_000;
const DEFAULT_CHUNK_BYTES = 256 * 1024;

export interface WebotStreamClientOptions {
  config: WebotConfig;
  logger: Logger;
  onEvent?: (frame: ServerEventFrame) => Promise<void> | void;
  rpcTimeoutMs?: number;
  pollIntervalMs?: number;
  maxPollAttempts?: number;
  backoffBaseMs?: number;
  backoffMaxMs?: number;
  chunkBytes?: number;
  fetchImpl?: typeof fetch;
}

interface PendingRpc {
  operationId: string;
  resolve: (frame: ServerResponseFrame) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

export interface SendTextOptions {
  operationId?: string;
  mentions?: string[];
  pollIntervalMs?: number;
  maxPollAttempts?: number;
}

export interface SendImageInput {
  filePath?: string;
  dataBase64?: string;
  operationId?: string;
  mediaId?: string;
}

export interface SendFileInput {
  filePath?: string;
  fileName?: string;
  dataBase64?: string;
  operationId?: string;
  mediaId?: string;
}

export interface WebotStreamEvents {
  hello: [frame: ServerHelloFrame];
  acked: [frame: ServerAckedFrame];
  fatal: [err: FatalStreamError];
  reconnecting: [info: { attempt: number; delayMs: number; reason: string }];
  disconnected: [info: { code: string | number; reason: string; retryable: boolean }];
}

function generateId(prefix: string): string {
  return `${prefix}-${crypto.randomUUID()}`;
}

function extractOperationState(body: unknown): SendOperationState {
  if (body && typeof body === "object") {
    const rec = body as Record<string, unknown>;
    if (typeof rec["state"] === "string" && rec["state"].length > 0) {
      return rec["state"] as SendOperationState;
    }
    if (typeof rec["status"] === "string" && rec["status"].length > 0) {
      return rec["status"] as SendOperationState;
    }
  }
  return "UNKNOWN";
}

function extractOperationId(body: unknown, fallback: string): string {
  if (body && typeof body === "object") {
    const rec = body as Record<string, unknown>;
    if (typeof rec["operationId"] === "string" && rec["operationId"].length > 0) {
      return rec["operationId"];
    }
  }
  return fallback;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function parseRetryAfterMs(header: string | null): number | undefined {
  if (!header) return undefined;
  const seconds = Number(header.trim());
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.round(seconds * 1000);
  }
  const dateMs = Date.parse(header);
  if (Number.isFinite(dateMs)) {
    return Math.max(0, dateMs - Date.now());
  }
  return undefined;
}

export class WebotStreamClient extends EventEmitter<WebotStreamEvents> {
  private readonly config: WebotConfig;
  private readonly logger: Logger;
  private readonly onEvent?: (frame: ServerEventFrame) => Promise<void> | void;
  private readonly rpcTimeoutMs: number;
  private readonly pollIntervalMs: number;
  private readonly maxPollAttempts: number;
  private readonly backoffBaseMs: number;
  private readonly backoffMaxMs: number;
  private readonly chunkBytes: number;
  private readonly fetchImpl: typeof fetch;

  private ws: WebSocket | null = null;
  private helloFrame: ServerHelloFrame | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private pendingRpcs = new Map<string, PendingRpc>();
  private eventQueue: Promise<void> = Promise.resolve();

  private stopped = false;
  private fatalError: FatalStreamError | null = null;
  private reconnectAttempt = 0;
  private sawCloseFrameForCurrentSocket = false;
  private readyWaiters: Array<{
    resolve: (hello: ServerHelloFrame) => void;
    reject: (err: Error) => void;
  }> = [];
  private abortController = new AbortController();

  constructor(options: WebotStreamClientOptions) {
    super();
    this.config = options.config;
    this.logger = options.logger;
    this.onEvent = options.onEvent;
    this.rpcTimeoutMs = options.rpcTimeoutMs ?? DEFAULT_RPC_TIMEOUT_MS;
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    this.maxPollAttempts = options.maxPollAttempts ?? DEFAULT_MAX_POLL_ATTEMPTS;
    this.backoffBaseMs = options.backoffBaseMs ?? DEFAULT_BACKOFF_BASE_MS;
    this.backoffMaxMs = options.backoffMaxMs ?? DEFAULT_BACKOFF_MAX_MS;
    this.chunkBytes = options.chunkBytes ?? DEFAULT_CHUNK_BYTES;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
  }

  get isReady(): boolean {
    return (
      this.ws !== null &&
      this.ws.readyState === WebSocket.OPEN &&
      this.helloFrame !== null
    );
  }

  get fatal(): FatalStreamError | null {
    return this.fatalError;
  }

  get connectionInfo(): ServerHelloFrame | null {
    return this.helloFrame;
  }

  async start(): Promise<void> {
    this.stopped = false;
    this.fatalError = null;
    this.abortController = new AbortController();
    await this.connectOnce();
  }

  async waitUntilReady(timeoutMs = 15_000): Promise<ServerHelloFrame> {
    if (this.fatalError) {
      throw this.fatalError;
    }
    if (this.isReady && this.helloFrame) {
      return this.helloFrame;
    }
    return new Promise<ServerHelloFrame>((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.readyWaiters.findIndex((w) => w.resolve === wrappedResolve);
        if (idx >= 0) this.readyWaiters.splice(idx, 1);
        reject(new Error(`Timed out waiting for webot.stream.v1 hello after ${timeoutMs}ms`));
      }, timeoutMs);
      const wrappedResolve = (hello: ServerHelloFrame) => {
        clearTimeout(timer);
        resolve(hello);
      };
      const wrappedReject = (err: Error) => {
        clearTimeout(timer);
        reject(err);
      };
      this.readyWaiters.push({ resolve: wrappedResolve, reject: wrappedReject });
    });
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.abortController.abort();
    this.clearTimers();
    this.failPendingRpcs(new Error("WebOT stream client stopped"));
    this.rejectReadyWaiters(new Error("WebOT stream client stopped"));

    const socket = this.ws;
    this.ws = null;
    this.helloFrame = null;

    if (socket) {
      await new Promise<void>((resolve) => {
        if (
          socket.readyState === WebSocket.CLOSED ||
          socket.readyState === WebSocket.CLOSING
        ) {
          resolve();
          return;
        }
        const done = () => resolve();
        socket.once("close", done);
        socket.close(1000, "client shutdown");
        setTimeout(() => {
          socket.terminate();
          resolve();
        }, 1_000).unref();
      });
    }
  }

  private clearTimers(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private rejectReadyWaiters(err: Error): void {
    const waiters = this.readyWaiters.splice(0, this.readyWaiters.length);
    for (const w of waiters) w.reject(err);
  }

  private resolveReadyWaiters(hello: ServerHelloFrame): void {
    const waiters = this.readyWaiters.splice(0, this.readyWaiters.length);
    for (const w of waiters) w.resolve(hello);
  }

  private failPendingRpcs(err: Error): void {
    for (const [requestId, pending] of this.pendingRpcs.entries()) {
      clearTimeout(pending.timer);
      pending.reject(err);
      this.pendingRpcs.delete(requestId);
    }
  }

  private triggerFatal(err: FatalStreamError): void {
    if (this.fatalError) return;
    this.fatalError = err;
    this.stopped = true;
    this.abortController.abort();
    this.clearTimers();
    this.logger.error("Fatal WebOT stream error; stopping reconnect", {
      code: err.code,
      status: err.status,
      reason: err.message,
    });
    this.failPendingRpcs(err);
    this.rejectReadyWaiters(err);

    const socket = this.ws;
    this.ws = null;
    this.helloFrame = null;
    if (socket && socket.readyState === WebSocket.OPEN) {
      socket.close(1008, err.code);
    }
    this.emit("fatal", err);
  }

  private computeBackoffMs(retryAfterMs?: number): number {
    if (retryAfterMs !== undefined && Number.isFinite(retryAfterMs) && retryAfterMs >= 0) {
      return retryAfterMs;
    }
    const exp = Math.min(
      this.backoffMaxMs,
      this.backoffBaseMs * Math.pow(2, Math.min(this.reconnectAttempt, 10)),
    );
    const jitter = Math.floor(Math.random() * Math.max(1, Math.floor(exp * 0.25)));
    return exp + jitter;
  }

  private scheduleReconnect(reason: string, retryAfterMs?: number): void {
    if (this.stopped || this.fatalError) return;
    if (this.reconnectTimer) return;

    const delayMs = this.computeBackoffMs(retryAfterMs);
    this.reconnectAttempt += 1;
    this.logger.warn("Scheduling WebOT stream reconnect with fresh ticket", {
      attempt: this.reconnectAttempt,
      delayMs,
      reason,
    });
    this.emit("reconnecting", { attempt: this.reconnectAttempt, delayMs, reason });

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.stopped || this.fatalError) return;
      void this.connectOnce();
    }, delayMs);
    this.reconnectTimer.unref?.();
  }

  private async exchangeTicket(): Promise<{
    ticket: TicketExchangeResponse;
    retryAfterMs?: number;
  }> {
    const url = `${this.config.baseUrl}/stream/v1/devices/${encodeURIComponent(this.config.deviceId)}/accounts/${encodeURIComponent(this.config.accountId)}/connections/open`;
    const body = {
      consumerId: this.config.consumerId,
      subscriptions: ["MESSAGE"],
      clientMeta: {
        name: CLIENT_NAME,
        version: CLIENT_VERSION,
      },
    };

    const res = await this.fetchImpl(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.config.apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
      signal: this.abortController.signal,
    });

    if (!res.ok) {
      let detail = "";
      let code: string | undefined;
      try {
        const text = await res.text();
        if (text) {
          try {
            const parsed = JSON.parse(text) as Record<string, unknown>;
            if (typeof parsed["code"] === "string") code = parsed["code"];
            if (typeof parsed["detail"] === "string") detail = parsed["detail"];
            else if (typeof parsed["title"] === "string") detail = parsed["title"];
            else if (typeof parsed["message"] === "string") detail = parsed["message"];
            else detail = text;
          } catch {
            detail = text;
          }
        }
      } catch {
        // Ignore body read failures; HTTP status is already captured.
      }

      if (isFatalHttpStatus(res.status) || code === "StreamConsumerOccupied") {
        throw new FatalStreamError(
          `Ticket exchange failed with HTTP ${res.status}${code ? ` (${code})` : ""}${detail ? `: ${detail}` : ""}`,
          { status: res.status, code: code ?? `HTTP_${res.status}` },
        );
      }

      const retryAfterMs = parseRetryAfterMs(res.headers.get("retry-after"));
      const err = new Error(
        `Ticket exchange failed with retryable HTTP ${res.status}${detail ? `: ${detail}` : ""}`,
      ) as Error & { retryAfterMs?: number };
      err.retryAfterMs = retryAfterMs;
      throw err;
    }

    const json = await res.json();
    const ticket = TicketExchangeResponseSchema.parse(json);
    return { ticket };
  }

  private async connectOnce(): Promise<void> {
    if (this.stopped || this.fatalError) return;

    let ticketInfo: TicketExchangeResponse;
    try {
      const exchanged = await this.exchangeTicket();
      ticketInfo = exchanged.ticket;
    } catch (err) {
      if (this.stopped) return;
      if (err instanceof FatalStreamError) {
        this.triggerFatal(err);
        return;
      }
      const retryAfterMs = (err as { retryAfterMs?: number }).retryAfterMs;
      this.logger.warn("Ticket exchange error", {
        error: err instanceof Error ? err.message : String(err),
      });
      this.scheduleReconnect(
        err instanceof Error ? err.message : "ticket exchange failed",
        retryAfterMs,
      );
      return;
    }

    if (this.stopped || this.fatalError) return;

    this.logger.info("Opening WebOT stream WebSocket", {
      endpoint: ticketInfo.endpoint,
      ticketId: ticketInfo.ticketId,
      protocol: ticketInfo.protocol,
    });

    this.sawCloseFrameForCurrentSocket = false;
    const socket = new WebSocket(ticketInfo.endpoint, STREAM_PROTOCOL, {
      headers: {
        "X-Webot-Stream-Ticket": ticketInfo.ticket,
      },
    });
    this.ws = socket;

    socket.on("message", (data) => {
      if (socket !== this.ws) return;
      const text = typeof data === "string" ? data : data.toString("utf8");
      this.handleRawMessage(text);
    });

    socket.on("error", (err) => {
      if (socket !== this.ws) return;
      this.logger.warn("WebOT stream WebSocket error", { error: err.message });
    });

    socket.on("close", (code, reasonBuf) => {
      if (socket !== this.ws) return;
      this.ws = null;
      this.helloFrame = null;
      this.clearTimers();
      const reason = reasonBuf.toString("utf8") || `ws closed (${code})`;
      this.failPendingRpcs(new Error(`WebOT stream closed: ${reason}`));

      if (this.stopped || this.fatalError || this.sawCloseFrameForCurrentSocket) {
        return;
      }
      this.emit("disconnected", { code, reason, retryable: true });
      this.scheduleReconnect(reason);
    });
  }

  private handleRawMessage(raw: string): void {
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(raw);
    } catch (err) {
      this.logger.warn("Ignoring malformed JSON frame from WebOT stream", {
        error: (err as Error).message,
      });
      return;
    }

    const parsed = ServerFrameSchema.safeParse(parsedJson);
    if (!parsed.success) {
      this.logger.warn("Ignoring unexpected frame schema from WebOT stream", {
        issues: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`),
      });
      return;
    }

    const frame = parsed.data;
    switch (frame.type) {
      case "hello":
        this.handleHello(frame);
        break;
      case "ping":
        this.sendPong(frame.connectionId, Date.now());
        break;
      case "pong":
        this.logger.debug("Received pong", {
          connectionId: frame.connectionId,
          timestamp: frame.timestamp,
        });
        break;
      case "event":
        this.eventQueue = this.eventQueue
          .then(() => this.handleEvent(frame))
          .catch((err) => {
            this.logger.error("Failed handling inbound event frame; not acked", {
              deliveryId: frame.deliveryId,
              cursor: frame.cursor,
              error: err instanceof Error ? err.message : String(err),
            });
          });
        break;
      case "acked":
        this.logger.debug("Server confirmed ack", {
          deliveryId: frame.deliveryId,
          cursor: frame.cursor,
        });
        this.emit("acked", frame);
        break;
      case "response":
        this.handleResponse(frame);
        break;
      case "error":
        this.handleErrorFrame(frame);
        break;
      case "close":
        this.handleCloseFrame(frame);
        break;
    }
  }

  private handleHello(frame: ServerHelloFrame): void {
    this.helloFrame = frame;
    this.reconnectAttempt = 0;
    this.logger.info("WebOT stream ready", {
      connectionId: frame.connectionId,
      deviceId: frame.deviceId,
      accountId: frame.accountId,
      heartbeatSeconds: frame.heartbeatSeconds,
      maxInFlightEvents: frame.maxInFlightEvents,
      maxFrameBytes: frame.maxFrameBytes,
    });

    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    const intervalMs = Math.max(1_000, frame.heartbeatSeconds * 1000);
    this.heartbeatTimer = setInterval(() => {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN || !this.helloFrame) {
        return;
      }
      const pingFrame: ClientPingPongFrame = {
        version: 1,
        type: "ping",
        connectionId: this.helloFrame.connectionId,
        timestamp: Date.now(),
      };
      this.sendJson(pingFrame);
    }, intervalMs);
    this.heartbeatTimer.unref?.();

    this.resolveReadyWaiters(frame);
    this.emit("hello", frame);
  }

  private sendPong(connectionId: string, timestamp: number): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    const pongFrame: ClientPingPongFrame = {
      version: 1,
      type: "pong",
      connectionId,
      timestamp,
    };
    this.sendJson(pongFrame);
  }

  private async handleEvent(frame: ServerEventFrame): Promise<void> {
    if (this.onEvent) {
      await this.onEvent(frame);
    }
    // Only send ack AFTER the handler (MCP channel notification emission) succeeded.
    const ackFrame: ClientAckFrame = {
      version: 1,
      type: "ack",
      connectionId: frame.connectionId,
      deliveryId: frame.deliveryId,
      cursor: frame.cursor,
    };
    this.sendJson(ackFrame);
    this.logger.debug("Sent ack for event frame", {
      deliveryId: frame.deliveryId,
      cursor: frame.cursor,
      eventCount: frame.events.length,
    });
  }

  private handleResponse(frame: ServerResponseFrame): void {
    const pending = this.pendingRpcs.get(frame.requestId);
    if (!pending) {
      this.logger.warn("Received response for unknown requestId", {
        requestId: frame.requestId,
        operationId: frame.operationId,
      });
      return;
    }
    clearTimeout(pending.timer);
    this.pendingRpcs.delete(frame.requestId);
    pending.resolve(frame);
  }

  private handleErrorFrame(frame: {
    code: string;
    status: number;
    title: string;
    retryable: boolean;
    requestId?: string;
    detail?: string;
  }): void {
    const rpcErr = new StreamRpcError({
      code: frame.code,
      status: frame.status,
      title: frame.title,
      retryable: frame.retryable,
      detail: frame.detail,
    });

    if (frame.requestId) {
      const pending = this.pendingRpcs.get(frame.requestId);
      if (pending) {
        clearTimeout(pending.timer);
        this.pendingRpcs.delete(frame.requestId);
        pending.reject(rpcErr);
      }
      if (frame.code === "StreamConsumerOccupied") {
        this.triggerFatal(
          new FatalStreamError(rpcErr.message, {
            status: frame.status,
            code: frame.code,
          }),
        );
      }
      return;
    }

    if (!frame.retryable || frame.code === "StreamConsumerOccupied") {
      this.triggerFatal(
        new FatalStreamError(rpcErr.message, {
          status: frame.status,
          code: frame.code,
        }),
      );
      return;
    }

    this.logger.warn("Received retryable stream error frame", {
      code: frame.code,
      status: frame.status,
      title: frame.title,
      detail: frame.detail,
    });
  }

  private handleCloseFrame(frame: {
    code: string | number;
    reason: string;
    retryable: boolean;
    retryAfterMs?: number;
  }): void {
    this.sawCloseFrameForCurrentSocket = true;
    this.clearTimers();
    this.emit("disconnected", {
      code: frame.code,
      reason: frame.reason,
      retryable: frame.retryable,
    });

    if (
      !frame.retryable ||
      frame.code === "StreamConsumerOccupied" ||
      frame.code === 401 ||
      frame.code === 403 ||
      frame.code === 409
    ) {
      this.triggerFatal(
        new FatalStreamError(
          `Stream closed permanently (${String(frame.code)}): ${frame.reason}`,
          {
            code: String(frame.code),
            status:
              typeof frame.code === "number"
                ? frame.code
                : frame.code === "StreamConsumerOccupied"
                  ? 409
                  : undefined,
          },
        ),
      );
      return;
    }

    this.failPendingRpcs(
      new Error(`Stream closed (${String(frame.code)}): ${frame.reason}`),
    );
    const socket = this.ws;
    this.ws = null;
    this.helloFrame = null;
    if (socket && socket.readyState === WebSocket.OPEN) {
      socket.close(1000, "server requested reconnect");
    }
    this.scheduleReconnect(frame.reason, frame.retryAfterMs);
  }

  private sendJson(
    frame: ClientAckFrame | ClientPingPongFrame | ClientRequestFrame,
  ): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      throw new Error("WebOT stream WebSocket is not open");
    }
    const payload = JSON.stringify(frame);
    if (
      this.helloFrame?.maxFrameBytes &&
      Buffer.byteLength(payload, "utf8") > this.helloFrame.maxFrameBytes
    ) {
      throw new Error(
        `Outgoing frame exceeds server maxFrameBytes (${this.helloFrame.maxFrameBytes})`,
      );
    }
    this.ws.send(payload);
  }

  async callRpc(
    operationId: RpcOperationId,
    options?: {
      pathExtra?: Record<string, string>;
      query?: Record<string, string>;
      headers?: { contentType?: string; ifMatch?: string };
      body?: unknown;
      timeoutMs?: number;
    },
  ): Promise<ServerResponseFrame> {
    if (this.fatalError) {
      throw this.fatalError;
    }
    if (!this.isReady) {
      await this.waitUntilReady(options?.timeoutMs ?? this.rpcTimeoutMs);
    }

    const requestId = generateId("req");
    const frame: ClientRequestFrame = {
      version: 1,
      type: "request",
      requestId,
      operationId,
      path: {
        deviceId: this.config.deviceId,
        accountId: this.config.accountId,
        ...(options?.pathExtra ?? {}),
      },
      query: options?.query ?? {},
      headers: options?.headers ?? {},
    };
    if (options?.body !== undefined) {
      frame.body = options.body;
      if (!frame.headers.contentType) {
        frame.headers.contentType = "application/json";
      }
    }

    const timeoutMs = options?.timeoutMs ?? this.rpcTimeoutMs;
    return new Promise<ServerResponseFrame>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRpcs.delete(requestId);
        reject(
          new Error(`RPC ${operationId} timed out after ${timeoutMs}ms (requestId=${requestId})`),
        );
      }, timeoutMs);

      this.pendingRpcs.set(requestId, { operationId, resolve, reject, timer });
      try {
        this.sendJson(frame);
      } catch (err) {
        clearTimeout(timer);
        this.pendingRpcs.delete(requestId);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private async pollSendOperation(
    pollOp:
      | "readTextOperationOnDevice"
      | "readImageOperationOnDevice"
      | "readFileOperationOnDevice",
    operationId: string,
    initialBody: unknown,
    opts?: {
      mediaId?: string;
      pollIntervalMs?: number;
      maxPollAttempts?: number;
    },
  ): Promise<SendOperationResult> {
    let lastBody = initialBody;
    let state = extractOperationState(initialBody);
    const interval = opts?.pollIntervalMs ?? this.pollIntervalMs;
    const maxAttempts = opts?.maxPollAttempts ?? this.maxPollAttempts;

    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      if (isTerminalSendState(state)) {
        return {
          operationId,
          state,
          uncertain: false,
          ...(opts?.mediaId ? { mediaId: opts.mediaId } : {}),
          raw: lastBody,
        };
      }
      if (!isUncertainSendState(state)) {
        break;
      }
      await sleep(interval, this.abortController.signal);
      if (this.stopped) break;

      try {
        const res = await this.callRpc(pollOp, {
          pathExtra: { operationId },
        });
        lastBody = res.body;
        state = extractOperationState(res.body);
      } catch (err) {
        // NEVER generate a new operationId or resend when polling fails.
        this.logger.warn("Polling send operation failed; keeping same operationId", {
          operationId,
          pollOp,
          attempt: attempt + 1,
          error: err instanceof Error ? err.message : String(err),
        });
        state = "UNKNOWN";
      }
    }

    const terminal = isTerminalSendState(state);
    return {
      operationId,
      state,
      uncertain: !terminal,
      ...(opts?.mediaId ? { mediaId: opts.mediaId } : {}),
      raw: lastBody,
      ...(!terminal
        ? {
            note: `Send outcome is ${state} for operationId ${operationId}. Do NOT retry with a new operationId; check or re-poll this operationId to avoid duplicate sends.`,
          }
        : {}),
    };
  }

  async readSelfProfile(): Promise<unknown> {
    const res = await this.callRpc("readWechatSelfProfileOnDevice");
    return res.body;
  }

  async sendText(
    peer: string,
    text: string,
    options?: SendTextOptions,
  ): Promise<SendOperationResult> {
    const operationId = options?.operationId ?? generateId("txt");
    const body: Record<string, unknown> = {
      operationId,
      peer,
      text,
    };
    if (options?.mentions && options.mentions.length > 0) {
      body["mentions"] = options.mentions;
    }

    let res: ServerResponseFrame;
    try {
      res = await this.callRpc("sendTextOnceOnDevice", { body });
    } catch (err) {
      // Timeout or drop after sending: poll SAME operationId, never re-send.
      this.logger.warn(
        "sendTextOnceOnDevice failed; polling same operationId instead of resending",
        {
          operationId,
          error: err instanceof Error ? err.message : String(err),
        },
      );
      return this.pollSendOperation("readTextOperationOnDevice", operationId, undefined, {
        pollIntervalMs: options?.pollIntervalMs,
        maxPollAttempts: options?.maxPollAttempts,
      });
    }

    const effectiveOpId = extractOperationId(res.body, operationId);
    const state = extractOperationState(res.body);
    if (res.status === 202 || isUncertainSendState(state)) {
      return this.pollSendOperation("readTextOperationOnDevice", effectiveOpId, res.body, {
        pollIntervalMs: options?.pollIntervalMs,
        maxPollAttempts: options?.maxPollAttempts,
      });
    }

    return {
      operationId: effectiveOpId,
      state,
      uncertain: !isTerminalSendState(state),
      raw: res.body,
    };
  }

  async uploadImageAsset(mediaId: string, dataBase64: string): Promise<ServerResponseFrame> {
    return this.callRpc("uploadImageAssetOnDevice", {
      body: { mediaId, data: dataBase64 },
    });
  }

  async sendImage(peer: string, input: SendImageInput): Promise<SendOperationResult> {
    const operationId = input.operationId ?? generateId("img");
    const mediaId = input.mediaId ?? generateId("media");

    let dataBase64 = input.dataBase64;
    if (!dataBase64) {
      if (!input.filePath) {
        throw new Error("sendImage requires either filePath or dataBase64");
      }
      const buf = await fs.readFile(input.filePath);
      dataBase64 = buf.toString("base64");
    }

    await this.uploadImageAsset(mediaId, dataBase64);

    let res: ServerResponseFrame;
    try {
      res = await this.callRpc("sendImageOnDevice", {
        body: { operationId, mediaId, peer },
      });
    } catch (err) {
      this.logger.warn(
        "sendImageOnDevice failed; polling same operationId instead of resending",
        {
          operationId,
          mediaId,
          error: err instanceof Error ? err.message : String(err),
        },
      );
      return this.pollSendOperation("readImageOperationOnDevice", operationId, undefined, {
        mediaId,
      });
    }

    const effectiveOpId = extractOperationId(res.body, operationId);
    const state = extractOperationState(res.body);
    if (res.status === 202 || isUncertainSendState(state)) {
      return this.pollSendOperation("readImageOperationOnDevice", effectiveOpId, res.body, {
        mediaId,
      });
    }

    return {
      operationId: effectiveOpId,
      state,
      uncertain: !isTerminalSendState(state),
      mediaId,
      raw: res.body,
    };
  }

  async sendFile(peer: string, input: SendFileInput): Promise<SendOperationResult> {
    const operationId = input.operationId ?? generateId("file");
    const mediaId = input.mediaId ?? generateId("media");

    let fileBuffer: Buffer;
    let fileName: string;
    if (input.filePath) {
      fileBuffer = await fs.readFile(input.filePath);
      fileName = input.fileName ?? path.basename(input.filePath);
    } else if (input.dataBase64 && input.fileName) {
      fileBuffer = Buffer.from(input.dataBase64, "base64");
      fileName = input.fileName;
    } else {
      throw new Error("sendFile requires either filePath or both dataBase64 and fileName");
    }

    const byteLength = fileBuffer.byteLength;
    const expectedSha256 = crypto.createHash("sha256").update(fileBuffer).digest("hex");

    const beginRes = await this.callRpc("beginFileAssetOnDevice", {
      body: { mediaId, fileName, byteLength, expectedSha256 },
    });

    let revision: number | string = 0;
    if (beginRes.body && typeof beginRes.body === "object") {
      const rec = beginRes.body as Record<string, unknown>;
      if (typeof rec["revision"] === "number" || typeof rec["revision"] === "string") {
        revision = rec["revision"];
      }
    }

    for (let offset = 0; offset < byteLength; offset += this.chunkBytes) {
      const chunk = fileBuffer.subarray(offset, Math.min(offset + this.chunkBytes, byteLength));
      const appendRes = await this.callRpc("appendFileAssetChunkOnDevice", {
        pathExtra: { mediaId },
        body: {
          offset,
          revision,
          data: chunk.toString("base64"),
        },
      });
      if (appendRes.body && typeof appendRes.body === "object") {
        const rec = appendRes.body as Record<string, unknown>;
        if (typeof rec["revision"] === "number" || typeof rec["revision"] === "string") {
          revision = rec["revision"];
        }
      }
    }

    await this.callRpc("completeFileAssetOnDevice", {
      pathExtra: { mediaId },
      body: { revision },
    });

    let res: ServerResponseFrame;
    try {
      res = await this.callRpc("sendFileOnDevice", {
        body: { operationId, mediaId, peer },
      });
    } catch (err) {
      this.logger.warn(
        "sendFileOnDevice failed; polling same operationId instead of resending",
        {
          operationId,
          mediaId,
          error: err instanceof Error ? err.message : String(err),
        },
      );
      return this.pollSendOperation("readFileOperationOnDevice", operationId, undefined, {
        mediaId,
      });
    }

    const effectiveOpId = extractOperationId(res.body, operationId);
    const state = extractOperationState(res.body);
    if (res.status === 202 || isUncertainSendState(state)) {
      return this.pollSendOperation("readFileOperationOnDevice", effectiveOpId, res.body, {
        mediaId,
      });
    }

    return {
      operationId: effectiveOpId,
      state,
      uncertain: !isTerminalSendState(state),
      mediaId,
      raw: res.body,
    };
  }

  private async downloadMedia(
    operationId:
      | "downloadChatImageFileOnDevice"
      | "downloadChatVoiceFileOnDevice"
      | "downloadChatVideoFileOnDevice"
      | "downloadChatFileFileOnDevice",
    mediaKind: "image" | "voice" | "video" | "file",
    serverId: string,
  ): Promise<DownloadedMediaResult> {
    const res = await this.callRpc(operationId, {
      pathExtra: { serverId },
    });
    const base64 =
      res.bodyBase64 ??
      (res.body && typeof res.body === "object" && typeof (res.body as Record<string, unknown>)["bodyBase64"] === "string"
        ? ((res.body as Record<string, unknown>)["bodyBase64"] as string)
        : "");
    return {
      serverId,
      mediaKind,
      contentType: res.headers.contentType,
      etag: res.headers.etag,
      data: Buffer.from(base64, "base64"),
    };
  }

  async downloadChatImage(serverId: string): Promise<DownloadedMediaResult> {
    return this.downloadMedia("downloadChatImageFileOnDevice", "image", serverId);
  }

  async downloadChatVoice(serverId: string): Promise<DownloadedMediaResult> {
    return this.downloadMedia("downloadChatVoiceFileOnDevice", "voice", serverId);
  }

  async downloadChatVideo(serverId: string): Promise<DownloadedMediaResult> {
    return this.downloadMedia("downloadChatVideoFileOnDevice", "video", serverId);
  }

  async downloadChatFile(serverId: string): Promise<DownloadedMediaResult> {
    return this.downloadMedia("downloadChatFileFileOnDevice", "file", serverId);
  }

  async querySavedConversations(query?: Record<string, string>): Promise<unknown> {
    const res = await this.callRpc("querySavedConversationsOnDevice", { query });
    return res.body;
  }

  async querySavedContacts(query?: Record<string, string>): Promise<unknown> {
    const res = await this.callRpc("querySavedContactsOnDevice", { query });
    return res.body;
  }

  async querySavedChatRooms(query?: Record<string, string>): Promise<unknown> {
    const res = await this.callRpc("querySavedChatRoomsOnDevice", { query });
    return res.body;
  }

  async querySavedChatRoomMembers(
    groupId: string,
    query?: Record<string, string>,
  ): Promise<unknown> {
    const res = await this.callRpc("querySavedChatRoomMembersOnDevice", {
      pathExtra: { groupId },
      query,
    });
    return res.body;
  }
}
