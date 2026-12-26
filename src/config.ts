import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import type { Logger } from "./logger.js";

export const DEFAULT_BASE_URL = "https://api.wechatwe.bot";
export const CONSUMER_ID_REGEX = /^[A-Za-z0-9_-]{16,64}$/;

export function getDefaultConfigPath(homeDir = os.homedir()): string {
  return path.join(homeDir, ".claude", "channels", "wechat-webot", "config.json");
}

export function generateConsumerId(): string {
  // 24 chars: "cc-webot-" (9) + 15 hex chars? 9 + 16 = 25 chars, strictly matches ^[A-Za-z0-9_-]{16,64}$
  return `cc-webot-${crypto.randomBytes(8).toString("hex")}`;
}

function normalizeBaseUrl(raw: string): string {
  const trimmed = raw.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid WEBOT_BASE_URL: "${trimmed}" is not a valid URL`);
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error(
      `Invalid WEBOT_BASE_URL protocol "${parsed.protocol}"; expected https: or http:`,
    );
  }
  // Remove trailing slashes so endpoint paths join predictably.
  return trimmed.replace(/\/+$/, "");
}

const RawConfigSchema = z.object({
  baseUrl: z.string().min(1).transform(normalizeBaseUrl),
  apiKey: z.string().min(1, "apiKey must not be empty"),
  deviceId: z.string().min(1, "deviceId must not be empty"),
  accountId: z.string().min(1, "accountId must not be empty"),
  consumerId: z
    .string()
    .regex(
      CONSUMER_ID_REGEX,
      "consumerId must be 16-64 characters matching ^[A-Za-z0-9_-]{16,64}$",
    ),
  groupRequireMention: z.boolean().default(true),
});

export type WebotConfig = z.infer<typeof RawConfigSchema>;

export interface LoadConfigOptions {
  env?: NodeJS.ProcessEnv;
  configPath?: string;
  logger?: Logger;
}

export interface WriteConfigInput {
  baseUrl?: string;
  apiKey: string;
  deviceId: string;
  accountId: string;
  consumerId?: string;
  groupRequireMention?: boolean;
}

function parseBoolEnv(raw: string | undefined, fallback: boolean): boolean {
  if (raw === undefined || raw.trim() === "") return fallback;
  const v = raw.trim().toLowerCase();
  if (v === "true" || v === "1" || v === "yes") return true;
  if (v === "false" || v === "0" || v === "no") return false;
  throw new Error(
    `Invalid boolean value "${raw}" for WEBOT_GROUP_REQUIRE_MENTION (use true/false)`,
  );
}

async function readConfigFileIfPresent(
  filePath: string,
  logger?: Logger,
): Promise<Record<string, unknown> | null> {
  let stats;
  try {
    stats = await fs.stat(filePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw err;
  }

  if (!stats.isFile()) {
    throw new Error(`Config path is not a regular file: ${filePath}`);
  }

  if (process.platform !== "win32") {
    const mode = stats.mode & 0o777;
    if ((mode & 0o077) !== 0) {
      const octal = mode.toString(8).padStart(4, "0");
      logger?.error("Config file permissions are too permissive", {
        configPath: filePath,
        mode: octal,
      });
      throw new Error(
        `Config file ${filePath} has overly permissive mode ${octal}. Run: chmod 600 "${filePath}"`,
      );
    }
  }

  const raw = await fs.readFile(filePath, "utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(
      `Failed to parse config file ${filePath} as JSON: ${(err as Error).message}`,
    );
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Config file ${filePath} must contain a JSON object`);
  }
  return parsed as Record<string, unknown>;
}

export async function loadConfig(
  options: LoadConfigOptions = {},
): Promise<WebotConfig> {
  const env = options.env ?? process.env;
  const configPath = options.configPath ?? getDefaultConfigPath();
  const fileData = await readConfigFileIfPresent(configPath, options.logger);

  const pickString = (
    envName: string,
    fileKey: string,
  ): string | undefined => {
    const envVal = env[envName];
    if (envVal !== undefined && envVal.trim() !== "") return envVal.trim();
    const fileVal = fileData?.[fileKey];
    if (typeof fileVal === "string" && fileVal.trim() !== "") {
      return fileVal.trim();
    }
    return undefined;
  };

  const fileMention =
    typeof fileData?.["groupRequireMention"] === "boolean"
      ? fileData["groupRequireMention"]
      : true;

  const candidate = {
    baseUrl: pickString("WEBOT_BASE_URL", "baseUrl") ?? DEFAULT_BASE_URL,
    apiKey: pickString("WEBOT_API_KEY", "apiKey") ?? "",
    deviceId: pickString("WEBOT_DEVICE_ID", "deviceId") ?? "",
    accountId: pickString("WEBOT_ACCOUNT_ID", "accountId") ?? "",
    consumerId:
      pickString("WEBOT_CONSUMER_ID", "consumerId") ?? generateConsumerId(),
    groupRequireMention: parseBoolEnv(
      env["WEBOT_GROUP_REQUIRE_MENTION"],
      fileMention,
    ),
  };

  const result = RawConfigSchema.safeParse(candidate);
  if (!result.success) {
    const details = result.error.issues
      .map((i) => `${i.path.join(".") || "config"}: ${i.message}`)
      .join("; ");
    throw new Error(
      `Invalid WeChat WebOT configuration (${details}). Run "claude-code-wechat-webot setup" or set WEBOT_* environment variables.`,
    );
  }
  return result.data;
}

export async function writeConfig(
  input: WriteConfigInput,
  configPath = getDefaultConfigPath(),
): Promise<WebotConfig> {
  const config = RawConfigSchema.parse({
    baseUrl: input.baseUrl ?? DEFAULT_BASE_URL,
    apiKey: input.apiKey,
    deviceId: input.deviceId,
    accountId: input.accountId,
    consumerId: input.consumerId ?? generateConsumerId(),
    groupRequireMention: input.groupRequireMention ?? true,
  });

  const dir = path.dirname(configPath);
  const createdDir = await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32" && (createdDir !== undefined || configPath === getDefaultConfigPath())) {
    await fs.chmod(dir, 0o700);
  }

  const serialized = `${JSON.stringify(config, null, 2)}\n`;
  await fs.writeFile(configPath, serialized, { encoding: "utf8", mode: 0o600 });
  if (process.platform !== "win32") {
    await fs.chmod(configPath, 0o600);
  }

  return config;
}
