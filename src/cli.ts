#!/usr/bin/env node
import readline from "node:readline/promises";
import {
  DEFAULT_BASE_URL,
  getDefaultConfigPath,
  loadConfig,
  writeConfig,
} from "./config.js";
import { createLogger } from "./logger.js";
import { WechatWebotMcpServer } from "./mcp-server.js";
import { CLIENT_NAME, CLIENT_VERSION } from "./protocol.js";
import { WebotStreamClient } from "./stream-client.js";

function parseFlag(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx === -1) return undefined;
  return args[idx + 1];
}

function printHelp(stream: NodeJS.WriteStream = process.stderr): void {
  stream.write(
    [
      `${CLIENT_NAME} v${CLIENT_VERSION}`,
      "",
      "Usage:",
      "  claude-code-wechat-webot [serve]   Start the stdio MCP channel server (default)",
      "  claude-code-wechat-webot setup     Create ~/.claude/channels/wechat-webot/config.json (mode 0600)",
      "  claude-code-wechat-webot --version Print version",
      "  claude-code-wechat-webot --help    Print help",
      "",
      "Setup flags:",
      "  --base-url <url>                API base URL (default: https://api.wechatwe.bot, local: http://127.0.0.1:28781)",
      "  --api-key <key>                 WeChat WebOT API key",
      "  --device-id <id>                Bound virtual deviceId",
      "  --account-id <id>               WeChat accountId",
      "  --consumer-id <id>              Optional consumerId (16-64 chars matching ^[A-Za-z0-9_-]{16,64}$)",
      "  --group-require-mention <bool>  Require @mention in @chatroom groups (default: true)",
      "  --config-path <path>            Override config file path",
      "",
    ].join("\n"),
  );
}

async function runSetup(args: string[]): Promise<void> {
  const configPath = parseFlag(args, "--config-path") ?? getDefaultConfigPath();
  let baseUrl = parseFlag(args, "--base-url");
  let apiKey = parseFlag(args, "--api-key");
  let deviceId = parseFlag(args, "--device-id");
  let accountId = parseFlag(args, "--account-id");
  const consumerId = parseFlag(args, "--consumer-id");
  const mentionRaw = parseFlag(args, "--group-require-mention");

  const needsPrompt = !apiKey || !deviceId || !accountId;
  if (needsPrompt) {
    if (!process.stdin.isTTY) {
      throw new Error(
        "Missing required setup flags (--api-key, --device-id, --account-id) in non-interactive mode.",
      );
    }
    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stderr,
    });
    try {
      if (!baseUrl) {
        const answer = (
          await rl.question(`Base URL [${DEFAULT_BASE_URL}]: `)
        ).trim();
        baseUrl = answer || DEFAULT_BASE_URL;
      }
      if (!apiKey) {
        apiKey = (await rl.question("API Key: ")).trim();
      }
      if (!deviceId) {
        deviceId = (await rl.question("Device ID: ")).trim();
      }
      if (!accountId) {
        accountId = (await rl.question("Account ID: ")).trim();
      }
    } finally {
      rl.close();
    }
  }

  let groupRequireMention = true;
  if (mentionRaw !== undefined) {
    const lower = mentionRaw.trim().toLowerCase();
    groupRequireMention = lower !== "false" && lower !== "0" && lower !== "no";
  }

  const saved = await writeConfig(
    {
      baseUrl: baseUrl ?? DEFAULT_BASE_URL,
      apiKey: apiKey ?? "",
      deviceId: deviceId ?? "",
      accountId: accountId ?? "",
      consumerId,
      groupRequireMention,
    },
    configPath,
  );

  process.stderr.write(
    [
      `Saved WeChat WebOT channel config to ${configPath} (mode 0600).`,
      `  baseUrl: ${saved.baseUrl}`,
      `  deviceId: ${saved.deviceId}`,
      `  accountId: ${saved.accountId}`,
      `  consumerId: ${saved.consumerId}`,
      `  groupRequireMention: ${saved.groupRequireMention}`,
      "",
      "Run Claude Code with:",
      "  claude --channels",
      "",
    ].join("\n"),
  );
}

async function runServe(): Promise<void> {
  const logger = createLogger({ scope: CLIENT_NAME });
  const config = await loadConfig({ logger });

  let mcpServer!: WechatWebotMcpServer;
  const streamClient = new WebotStreamClient({
    config,
    logger,
    onEvent: async (frame) => {
      await mcpServer.handleEventFrame(frame);
    },
  });

  mcpServer = new WechatWebotMcpServer({
    config,
    streamClient,
    logger,
  });

  streamClient.on("fatal", (err) => {
    logger.error("Exiting due to non-retryable WeChat WebOT stream error", {
      code: err.code,
      status: err.status,
      reason: err.message,
    });
    process.exitCode = 1;
    void streamClient.stop().finally(() => {
      process.exit(1);
    });
  });

  streamClient.on("hello", () => {
    void streamClient
      .readSelfProfile()
      .then((profile) => mcpServer.setSelfProfile(profile))
      .catch((err) => {
        logger.warn("Unable to prefetch WeChat self profile", {
          error: err instanceof Error ? err.message : String(err),
        });
      });
  });

  const shutdown = (signal: string) => {
    logger.info("Shutting down WeChat WebOT MCP channel", { signal });
    void streamClient
      .stop()
      .then(() => mcpServer.server.close())
      .finally(() => {
        process.exit(0);
      });
  };

  process.once("SIGINT", () => shutdown("SIGINT"));
  process.once("SIGTERM", () => shutdown("SIGTERM"));

  await mcpServer.connectStdio();
  logger.info("MCP stdio server connected; starting webot.stream.v1 connection", {
    baseUrl: config.baseUrl,
    deviceId: config.deviceId,
    accountId: config.accountId,
    consumerId: config.consumerId,
  });
  await streamClient.start();
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const cmd = args[0];

  if (cmd === "--help" || cmd === "-h") {
    printHelp();
    return;
  }
  if (cmd === "--version" || cmd === "-v") {
    process.stderr.write(`${CLIENT_VERSION}\n`);
    return;
  }
  if (cmd === "setup") {
    await runSetup(args.slice(1));
    return;
  }
  if (cmd === undefined || cmd === "serve") {
    await runServe();
    return;
  }
  process.stderr.write(`Unknown command: ${cmd}\n\n`);
  printHelp();
  process.exit(1);
}

main().catch((err) => {
  process.stderr.write(
    `${JSON.stringify({
      ts: new Date().toISOString(),
      level: "error",
      scope: CLIENT_NAME,
      msg: err instanceof Error ? err.message : String(err),
    })}\n`,
  );
  process.exit(1);
});
