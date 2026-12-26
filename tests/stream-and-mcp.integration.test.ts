import crypto from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { NotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocketServer, type WebSocket as WsSocket } from "ws";
import { z } from "zod/v4";
import { loadConfig, writeConfig } from "../src/config.js";
import { createLogger } from "../src/logger.js";
import {
  CHANNEL_NOTIFICATION_METHOD,
  WechatWebotMcpServer,
} from "../src/mcp-server.js";
import { STREAM_PROTOCOL, type ServerFrame } from "../src/protocol.js";
import { WebotStreamClient } from "../src/stream-client.js";

const ChannelNotificationSchema = NotificationSchema.extend({
  method: z.literal(CHANNEL_NOTIFICATION_METHOD),
  params: z.object({
    content: z.string(),
    meta: z.record(z.string(), z.string()),
  }),
});

interface MockServerState {
  openCalls: Array<{
    path: string;
    auth: string | undefined;
    body: Record<string, unknown>;
    ticket: string;
  }>;
  wsHeaders: Array<{
    protocol: string | undefined;
    ticket: string | undefined;
  }>;
  clientFrames: Array<Record<string, unknown>>;
  sockets: WsSocket[];
  openHandler?: (
    req: http.IncomingMessage,
    body: Record<string, unknown>,
    res: http.ServerResponse,
    callIndex: number,
  ) => boolean;
  rpcHandler?: (
    frame: Record<string, unknown>,
    ws: WsSocket,
  ) => void;
}

async function createMockStreamServer() {
  const state: MockServerState = {
    openCalls: [],
    wsHeaders: [],
    clientFrames: [],
    sockets: [],
  };

  let ticketSeq = 0;
  let connSeq = 0;

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c as Buffer));
    req.on("end", () => {
      const rawBody = Buffer.concat(chunks).toString("utf8");
      const body = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {};
      const callIndex = state.openCalls.length;
      const ticket = `ticket-${++ticketSeq}`;
      state.openCalls.push({
        path: req.url ?? "",
        auth: req.headers.authorization,
        body,
        ticket,
      });

      if (state.openHandler?.(req, body, res, callIndex)) {
        return;
      }

      const addr = server.address() as AddressInfo;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          endpoint: `ws://127.0.0.1:${addr.port}/stream/v1/connect`,
          ticket,
          ticketId: `tid-${ticketSeq}`,
          expiresIn: 60,
          heartbeatSeconds: 60,
          protocol: STREAM_PROTOCOL,
        }),
      );
    });
  });

  const wss = new WebSocketServer({
    server,
    path: "/stream/v1/connect",
    handleProtocols: (protocols) => {
      if (protocols.has(STREAM_PROTOCOL)) return STREAM_PROTOCOL;
      return false;
    },
  });

  wss.on("connection", (ws, req) => {
    state.sockets.push(ws);
    const connId = `conn-${++connSeq}`;
    state.wsHeaders.push({
      protocol: req.headers["sec-websocket-protocol"],
      ticket:
        typeof req.headers["x-webot-stream-ticket"] === "string"
          ? req.headers["x-webot-stream-ticket"]
          : undefined,
    });

    const hello: ServerFrame = {
      version: 1,
      type: "hello",
      connectionId: connId,
      deviceId: "dev-001",
      accountId: "acct-001",
      consumerId: "cc-webot-test-consumer-01",
      cursor: 0,
      headCursor: 0,
      heartbeatSeconds: 60,
      maxInFlightEvents: 8,
      maxFrameBytes: 4 * 1024 * 1024,
    };
    ws.send(JSON.stringify(hello));

    ws.on("message", (data) => {
      const frame = JSON.parse(data.toString("utf8")) as Record<string, unknown>;
      state.clientFrames.push(frame);

      if (frame["type"] === "ack") {
        ws.send(
          JSON.stringify({
            version: 1,
            type: "acked",
            connectionId: frame["connectionId"],
            deliveryId: frame["deliveryId"],
            cursor: frame["cursor"],
          }),
        );
        return;
      }

      if (frame["type"] === "ping") {
        ws.send(
          JSON.stringify({
            version: 1,
            type: "pong",
            connectionId: frame["connectionId"],
            timestamp: frame["timestamp"],
          }),
        );
        return;
      }

      if (frame["type"] === "request") {
        state.rpcHandler?.(frame, ws);
      }
    });
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address() as AddressInfo;

  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    state,
    sendFrame(frame: ServerFrame, socketIndex = state.sockets.length - 1) {
      const ws = state.sockets[socketIndex];
      if (!ws) throw new Error(`No socket at index ${socketIndex}`);
      ws.send(JSON.stringify(frame));
    },
    async close() {
      for (const s of state.sockets) {
        s.terminate();
      }
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function assertStrictClientFrameKeys(frame: Record<string, unknown>) {
  expect("bodyBase64" in frame).toBe(false);
  if (frame["type"] === "ack") {
    expect(Object.keys(frame).sort()).toEqual([
      "connectionId",
      "cursor",
      "deliveryId",
      "type",
      "version",
    ]);
  } else if (frame["type"] === "ping" || frame["type"] === "pong") {
    expect(Object.keys(frame).sort()).toEqual([
      "connectionId",
      "timestamp",
      "type",
      "version",
    ]);
  } else if (frame["type"] === "request") {
    const allowed = new Set([
      "version",
      "type",
      "requestId",
      "operationId",
      "path",
      "query",
      "headers",
      "body",
    ]);
    for (const k of Object.keys(frame)) {
      expect(allowed.has(k), `Unexpected extra field "${k}" on request frame`).toBe(true);
    }
  }
}

async function waitFor(fn: () => boolean, timeoutMs = 4000): Promise<void> {
  const start = Date.now();
  while (!fn()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error(`Timed out waiting for condition after ${timeoutMs}ms`);
    }
    await new Promise((r) => setTimeout(r, 15));
  }
}

describe("config & logger", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    await Promise.all(
      tempDirs.splice(0).map((d) => fs.rm(d, { recursive: true, force: true })),
    );
  });

  it("writes config with 0600 mode and rejects overly permissive modes on POSIX", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "webot-cfg-"));
    tempDirs.push(tmp);
    const configPath = path.join(tmp, "channels", "config.json");

    const written = await writeConfig(
      {
        baseUrl: "https://api.wechatwe.bot/",
        apiKey: "sk-test-123",
        deviceId: "dev-1",
        accountId: "acct-1",
        consumerId: "cc-webot-consumer-001",
      },
      configPath,
    );
    expect(written.baseUrl).toBe("https://api.wechatwe.bot");

    if (process.platform !== "win32") {
      const stat = await fs.stat(configPath);
      expect(stat.mode & 0o777).toBe(0o600);
      const dirStat = await fs.stat(path.dirname(configPath));
      expect(dirStat.mode & 0o777).toBe(0o700);
    }

    const loaded = await loadConfig({ configPath, env: {} });
    expect(loaded.apiKey).toBe("sk-test-123");
    expect(loaded.groupRequireMention).toBe(true);

    if (process.platform !== "win32") {
      await fs.chmod(configPath, 0o644);
      await expect(loadConfig({ configPath, env: {} })).rejects.toThrow(/0644/);
    }
  });

  it("logger writes strictly to stderr, never stdout, and redacts secrets", () => {
    const stdoutSpy = vi.spyOn(process.stdout, "write");
    const stderrChunks: string[] = [];
    const logger = createLogger({
      level: "debug",
      sink: { write: (chunk) => { stderrChunks.push(chunk); return true; } },
    });

    logger.info("Connecting with Bearer super-secret-token", {
      apiKey: "sk-secret",
      ticket: "tkt-secret",
      authorization: "Bearer another-secret",
      deviceId: "dev-1",
    });

    expect(stdoutSpy).not.toHaveBeenCalled();
    expect(stderrChunks.length).toBe(1);
    const parsed = JSON.parse(stderrChunks[0]!) as Record<string, unknown>;
    expect(parsed["msg"]).toBe("Connecting with Bearer [REDACTED]");
    const meta = parsed["meta"] as Record<string, unknown>;
    expect(meta["apiKey"]).toBe("[REDACTED]");
    expect(meta["ticket"]).toBe("[REDACTED]");
    expect(meta["authorization"]).toBe("[REDACTED]");
    expect(meta["deviceId"]).toBe("dev-1");
  });
});

describe("webot.stream.v1 + MCP channel integration", () => {
  let mock: Awaited<ReturnType<typeof createMockStreamServer>> | null = null;
  let streamClient: WebotStreamClient | null = null;
  let mcpClient: Client | null = null;
  let mcpServer: WechatWebotMcpServer | null = null;
  const tempDirs: string[] = [];

  afterEach(async () => {
    await mcpClient?.close().catch(() => undefined);
    await mcpServer?.server.close().catch(() => undefined);
    await streamClient?.stop().catch(() => undefined);
    await mock?.close().catch(() => undefined);
    mock = null;
    streamClient = null;
    mcpClient = null;
    mcpServer = null;
    await Promise.all(
      tempDirs.splice(0).map((d) => fs.rm(d, { recursive: true, force: true })),
    );
  });

  it("handles capabilities, inbound DM/@chatroom, dedupe, ack->acked, all tools, media, and UNKNOWN polling", async () => {
    mock = await createMockStreamServer();
    const stderrLogs: string[] = [];
    const logger = createLogger({
      level: "debug",
      sink: { write: (c) => { stderrLogs.push(c); return true; } },
    });

    const receivedChunks: Buffer[] = [];
    let expectedUploadSha = "";
    const uploadedImageBodies: unknown[] = [];
    const sendTextCalls: string[] = [];
    const readTextPollCalls: string[] = [];
    let textPollCount = 0;
    let unknownPollCount = 0;

    mock.state.rpcHandler = (frame, ws) => {
      const op = frame["operationId"] as string;
      const reqId = frame["requestId"] as string;
      const body = (frame["body"] ?? {}) as Record<string, unknown>;
      const p = (frame["path"] ?? {}) as Record<string, string>;

      const reply = (
        status: number,
        resBody?: unknown,
        extra?: { bodyBase64?: string; headers?: Record<string, string> },
      ) => {
        ws.send(
          JSON.stringify({
            version: 1,
            type: "response",
            requestId: reqId,
            operationId: op,
            status,
            headers: extra?.headers ?? { contentType: "application/json" },
            ...(resBody !== undefined ? { body: resBody } : {}),
            ...(extra?.bodyBase64 !== undefined ? { bodyBase64: extra.bodyBase64 } : {}),
          }),
        );
      };

      switch (op) {
        case "readWechatSelfProfileOnDevice":
          reply(200, { wxid: "wxid_bot", nickname: "WebOTBot" });
          break;
        case "querySavedConversationsOnDevice":
          reply(200, { items: [{ id: "wxid_alice", title: "Alice" }] });
          break;
        case "querySavedContactsOnDevice":
          reply(200, { items: [{ wxid: "wxid_alice", nickname: "Alice" }] });
          break;
        case "querySavedChatRoomsOnDevice":
          reply(200, { items: [{ groupId: "999@chatroom", name: "Team" }] });
          break;
        case "querySavedChatRoomMembersOnDevice":
          reply(200, { groupId: p["groupId"], members: ["wxid_alice", "wxid_bot"] });
          break;
        case "sendTextOnceOnDevice": {
          const opId = body["operationId"] as string;
          sendTextCalls.push(opId);
          if (body["text"] === "trigger-unknown") {
            reply(202, { operationId: opId, state: "UNKNOWN" });
          } else {
            reply(202, { operationId: opId, state: "QUEUED" });
          }
          break;
        }
        case "readTextOperationOnDevice": {
          const opId = p["operationId"]!;
          readTextPollCalls.push(opId);
          if (opId === "op-unknown-fixed") {
            unknownPollCount += 1;
            reply(200, {
              operationId: opId,
              state: unknownPollCount === 1 ? "MAY_HAVE_SENT" : "UNKNOWN",
            });
          } else {
            textPollCount += 1;
            reply(200, {
              operationId: opId,
              state: textPollCount >= 2 ? "SENT" : "QUEUED",
            });
          }
          break;
        }
        case "uploadImageAssetOnDevice":
          uploadedImageBodies.push(body);
          reply(200, { mediaId: body["mediaId"], uploaded: true });
          break;
        case "sendImageOnDevice":
          reply(202, { operationId: body["operationId"], state: "QUEUED" });
          break;
        case "readImageOperationOnDevice":
          reply(200, { operationId: p["operationId"], state: "SENT" });
          break;
        case "beginFileAssetOnDevice":
          expectedUploadSha = body["expectedSha256"] as string;
          receivedChunks.length = 0;
          reply(200, { mediaId: body["mediaId"], revision: 1 });
          break;
        case "appendFileAssetChunkOnDevice":
          receivedChunks.push(Buffer.from(body["data"] as string, "base64"));
          reply(200, { revision: (body["revision"] as number) + 1 });
          break;
        case "completeFileAssetOnDevice": {
          const actualSha = crypto
            .createHash("sha256")
            .update(Buffer.concat(receivedChunks))
            .digest("hex");
          expect(actualSha).toBe(expectedUploadSha);
          reply(200, { mediaId: p["mediaId"], completed: true });
          break;
        }
        case "sendFileOnDevice":
          reply(202, { operationId: body["operationId"], state: "QUEUED" });
          break;
        case "readFileOperationOnDevice":
          reply(200, { operationId: p["operationId"], state: "DELIVERED" });
          break;
        case "downloadChatImageFileOnDevice":
          reply(200, undefined, {
            headers: { contentType: "image/png" },
            bodyBase64: Buffer.from("img-bytes").toString("base64"),
          });
          break;
        case "downloadChatVoiceFileOnDevice":
          reply(200, undefined, {
            headers: { contentType: "audio/silk" },
            bodyBase64: Buffer.from("voice-bytes").toString("base64"),
          });
          break;
        case "downloadChatVideoFileOnDevice":
          reply(200, undefined, {
            headers: { contentType: "video/mp4" },
            bodyBase64: Buffer.from("video-bytes").toString("base64"),
          });
          break;
        case "downloadChatFileFileOnDevice":
          reply(200, undefined, {
            headers: { contentType: "application/pdf" },
            bodyBase64: Buffer.from("file-bytes").toString("base64"),
          });
          break;
      }
    };

    const config = {
      baseUrl: mock.baseUrl,
      apiKey: "sk-live-test",
      deviceId: "dev-001",
      accountId: "acct-001",
      consumerId: "cc-webot-test-consumer-01",
      groupRequireMention: true,
    };

    const ackedDeliveries: string[] = [];
    const callOrder: string[] = [];

    streamClient = new WebotStreamClient({
      config,
      logger,
      pollIntervalMs: 10,
      maxPollAttempts: 3,
      chunkBytes: 5,
      onEvent: async (frame) => {
        await mcpServer!.handleEventFrame(frame);
        callOrder.push(`emitted:${frame.deliveryId}`);
      },
    });
    streamClient.on("acked", (frame) => {
      ackedDeliveries.push(frame.deliveryId);
      callOrder.push(`acked:${frame.deliveryId}`);
    });

    mcpServer = new WechatWebotMcpServer({ config, streamClient, logger });

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    mcpClient = new Client({ name: "test-host", version: "1.0.0" });

    const notifications: Array<{ content: string; meta: Record<string, string> }> = [];
    mcpClient.setNotificationHandler(ChannelNotificationSchema, async (n) => {
      notifications.push(n.params);
    });

    await mcpServer.server.connect(serverTransport);
    await mcpClient.connect(clientTransport);

    // 1. Capabilities check
    const caps = mcpClient.getServerCapabilities();
    expect(caps?.experimental).toHaveProperty("claude/channel");
    expect(caps?.tools).toBeDefined();

    // Start stream and verify Step 1 + Step 2 handshake
    await streamClient.start();
    await streamClient.waitUntilReady();

    expect(mock.state.openCalls.length).toBe(1);
    expect(mock.state.openCalls[0]?.path).toBe(
      "/stream/v1/devices/dev-001/accounts/acct-001/connections/open",
    );
    expect(mock.state.openCalls[0]?.auth).toBe("Bearer sk-live-test");
    expect(mock.state.openCalls[0]?.body).toEqual({
      consumerId: "cc-webot-test-consumer-01",
      subscriptions: ["MESSAGE"],
      clientMeta: { name: "claude-code-wechat-webot", version: "0.1.0" },
    });
    expect(mock.state.wsHeaders[0]?.protocol).toBe(STREAM_PROTOCOL);
    expect(mock.state.wsHeaders[0]?.ticket).toBe("ticket-1");

    // 2. Get profile (also caches wxid_bot / WebOTBot for @mention detection)
    const profileRes = await mcpClient.callTool({ name: "wechat_get_profile", arguments: {} });
    const profileJson = JSON.parse((profileRes.content as Array<{ text: string }>)[0]!.text);
    expect(profileJson.profile.wxid).toBe("wxid_bot");

    // 3. Inbound DM -> notification + ack -> acked
    mock.sendFrame({
      version: 1,
      type: "event",
      connectionId: "conn-1",
      deliveryId: "del-1",
      cursor: 1,
      streamKind: "SYNC_EVENTS",
      events: [
        {
          type: "MESSAGE",
          fromUser: "wxid_alice",
          fromUserName: "Alice",
          msgId: "m-dm-1",
          msgType: 1,
          content: "Hello Claude!",
        },
      ],
    });
    await waitFor(() => ackedDeliveries.includes("del-1"));
    expect(callOrder.indexOf("emitted:del-1")).toBeLessThan(
      callOrder.indexOf("acked:del-1"),
    );

    // 4. Inbound @chatroom unmentioned (skipped, still acked) + mentioned (emitted) + duplicate (skipped)
    mock.sendFrame({
      version: 1,
      type: "event",
      connectionId: "conn-1",
      deliveryId: "del-2",
      cursor: 2,
      streamKind: "SYNC_EVENTS",
      events: [
        {
          fromUser: "wxid_bob",
          toUser: "999@chatroom",
          msgId: "m-grp-skip",
          content: "casual chat",
        },
        {
          fromUser: "wxid_bob",
          toUser: "999@chatroom",
          msgId: "m-grp-hit",
          content: "@WebOTBot\u2005status please",
        },
        {
          fromUser: "wxid_bob",
          toUser: "999@chatroom",
          msgId: "m-grp-hit",
          content: "@WebOTBot\u2005status please",
        },
      ],
    });
    await waitFor(() => ackedDeliveries.includes("del-2"));

    expect(notifications).toHaveLength(2);
    expect(notifications[0]?.content).toBe("Hello Claude!");
    expect(notifications[0]?.meta["chat_type"]).toBe("dm");
    expect(notifications[0]?.meta["chat_id"]).toBe("wxid_alice");
    expect(notifications[1]?.content).toBe("@WebOTBot\u2005status please");
    expect(notifications[1]?.meta["chat_type"]).toBe("group");
    expect(notifications[1]?.meta["chat_id"]).toBe("999@chatroom");
    expect(notifications[1]?.meta["mentioned"]).toBe("true");
    for (const n of notifications) {
      for (const k of Object.keys(n.meta)) {
        expect(k).toMatch(/^[A-Za-z0-9_]+$/);
      }
    }

    // 5. wechat_list_conversations variants
    const convRes = await mcpClient.callTool({
      name: "wechat_list_conversations",
      arguments: {},
    });
    expect(
      JSON.parse((convRes.content as Array<{ text: string }>)[0]!.text).data.items[0].id,
    ).toBe("wxid_alice");

    const membersRes = await mcpClient.callTool({
      name: "wechat_list_conversations",
      arguments: { kind: "chatroom_members", groupId: "999@chatroom" },
    });
    expect(
      JSON.parse((membersRes.content as Array<{ text: string }>)[0]!.text).data.members,
    ).toContain("wxid_bot");

    // 6. wechat_send_text normal 202 -> poll -> SENT
    const sendTextRes = await mcpClient.callTool({
      name: "wechat_send_text",
      arguments: { peer: "wxid_alice", text: "Hi Alice!", operationId: "op-text-1" },
    });
    const sendTextJson = JSON.parse((sendTextRes.content as Array<{ text: string }>)[0]!.text);
    expect(sendTextJson.operationId).toBe("op-text-1");
    expect(sendTextJson.state).toBe("SENT");
    expect(sendTextJson.uncertain).toBe(false);

    // 7. UNKNOWN send-op polling keeps SAME operationId and never resends
    const unknownRes = await mcpClient.callTool({
      name: "wechat_send_text",
      arguments: {
        peer: "wxid_alice",
        text: "trigger-unknown",
        operationId: "op-unknown-fixed",
      },
    });
    const unknownJson = JSON.parse((unknownRes.content as Array<{ text: string }>)[0]!.text);
    expect(unknownJson.operationId).toBe("op-unknown-fixed");
    expect(unknownJson.state).toBe("UNKNOWN");
    expect(unknownJson.uncertain).toBe(true);
    expect(unknownJson.note).toMatch(/Do NOT retry with a new operationId/i);
    expect(sendTextCalls.filter((id) => id === "op-unknown-fixed")).toHaveLength(1);
    expect(readTextPollCalls.filter((id) => id === "op-unknown-fixed")).toHaveLength(3);

    // 8. wechat_send_image
    const imgRes = await mcpClient.callTool({
      name: "wechat_send_image",
      arguments: {
        peer: "wxid_alice",
        dataBase64: Buffer.from("fake-png").toString("base64"),
        operationId: "op-img-1",
      },
    });
    const imgJson = JSON.parse((imgRes.content as Array<{ text: string }>)[0]!.text);
    expect(imgJson.state).toBe("SENT");
    expect(uploadedImageBodies).toHaveLength(1);

    // 9. wechat_send_file (chunked upload + SHA-256 verified by mock)
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "webot-file-"));
    tempDirs.push(tmpDir);
    const sampleFile = path.join(tmpDir, "report.txt");
    await fs.writeFile(sampleFile, "hello chunked upload!", "utf8");
    const fileRes = await mcpClient.callTool({
      name: "wechat_send_file",
      arguments: {
        peer: "wxid_alice",
        filePath: sampleFile,
        operationId: "op-file-1",
      },
    });
    const fileJson = JSON.parse((fileRes.content as Array<{ text: string }>)[0]!.text);
    expect(fileJson.state).toBe("DELIVERED");

    // 10. Inbound media download helpers
    expect((await streamClient.downloadChatImage("s1")).data.toString()).toBe("img-bytes");
    expect((await streamClient.downloadChatVoice("s2")).data.toString()).toBe("voice-bytes");
    expect((await streamClient.downloadChatVideo("s3")).data.toString()).toBe("video-bytes");
    expect((await streamClient.downloadChatFile("s4")).data.toString()).toBe("file-bytes");

    // Verify all client->server frames obeyed strict schema (no extra fields / no bodyBase64)
    for (const frame of mock.state.clientFrames) {
      assertStrictClientFrameKeys(frame);
    }
    expect(stderrLogs.length).toBeGreaterThan(0);
  });

  it("reconnects with a FRESH ticket on retryable: true close frame", async () => {
    mock = await createMockStreamServer();
    const logger = createLogger({ level: "silent", sink: { write: () => true } });
    const hellos: string[] = [];

    streamClient = new WebotStreamClient({
      config: {
        baseUrl: mock.baseUrl,
        apiKey: "sk-test",
        deviceId: "dev-001",
        accountId: "acct-001",
        consumerId: "cc-webot-reconnect-01",
        groupRequireMention: true,
      },
      logger,
      backoffBaseMs: 20,
    });
    streamClient.on("hello", (h) => hellos.push(h.connectionId));

    await streamClient.start();
    await waitFor(() => hellos.length === 1);

    mock.sendFrame(
      {
        version: 1,
        type: "close",
        code: "ServerRestarting",
        reason: "rolling deploy",
        retryable: true,
        retryAfterMs: 30,
      },
      0,
    );

    await waitFor(() => hellos.length === 2);
    expect(mock.state.openCalls).toHaveLength(2);
    expect(mock.state.wsHeaders[0]?.ticket).toBe("ticket-1");
    expect(mock.state.wsHeaders[1]?.ticket).toBe("ticket-2");
    expect(mock.state.wsHeaders[0]?.ticket).not.toBe(mock.state.wsHeaders[1]?.ticket);
  });

  it("stops reconnecting fatally on 409 StreamConsumerOccupied (HTTP and WS close)", async () => {
    // Case A: HTTP 409 during Step 1 ticket exchange
    mock = await createMockStreamServer();
    mock.state.openHandler = (_req, _body, res) => {
      res.writeHead(409, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          code: "StreamConsumerOccupied",
          title: "Consumer already connected",
        }),
      );
      return true;
    };
    const logger = createLogger({ level: "silent", sink: { write: () => true } });
    let fatalCount = 0;

    streamClient = new WebotStreamClient({
      config: {
        baseUrl: mock.baseUrl,
        apiKey: "sk-test",
        deviceId: "dev-001",
        accountId: "acct-001",
        consumerId: "cc-webot-occupied-001",
        groupRequireMention: true,
      },
      logger,
      backoffBaseMs: 10,
    });
    streamClient.on("fatal", () => {
      fatalCount += 1;
    });

    await streamClient.start();
    await new Promise((r) => setTimeout(r, 120));
    expect(fatalCount).toBe(1);
    expect(mock.state.openCalls).toHaveLength(1);
    expect(streamClient.fatal?.code).toBe("StreamConsumerOccupied");
    await streamClient.stop();
    await mock.close();

    // Case B: WS close frame with retryable: false / 409
    mock = await createMockStreamServer();
    fatalCount = 0;
    streamClient = new WebotStreamClient({
      config: {
        baseUrl: mock.baseUrl,
        apiKey: "sk-test",
        deviceId: "dev-001",
        accountId: "acct-001",
        consumerId: "cc-webot-occupied-002",
        groupRequireMention: true,
      },
      logger,
      backoffBaseMs: 10,
    });
    streamClient.on("fatal", () => {
      fatalCount += 1;
    });
    await streamClient.start();
    await streamClient.waitUntilReady();

    mock.sendFrame({
      version: 1,
      type: "close",
      code: "StreamConsumerOccupied",
      reason: "replaced by another consumer",
      retryable: false,
    });

    await waitFor(() => fatalCount === 1);
    await new Promise((r) => setTimeout(r, 120));
    expect(mock.state.openCalls).toHaveLength(1);
  });
});
