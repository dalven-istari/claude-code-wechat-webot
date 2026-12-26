export type LogLevel = "debug" | "info" | "warn" | "error" | "silent";

const LEVEL_PRIORITY: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
  silent: 100,
};

const SENSITIVE_KEY_PATTERN =
  /api[-_]?key|authorization|ticket|secret|token|password|cookie/i;

const BEARER_PATTERN = /Bearer\s+[A-Za-z0-9._~+/=-]+/gi;

export interface LoggerSink {
  write(chunk: string): boolean | void;
}

export interface Logger {
  debug(message: string, meta?: Record<string, unknown>): void;
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  error(message: string, meta?: Record<string, unknown>): void;
  level: LogLevel;
}

export function parseLogLevel(raw: string | undefined): LogLevel {
  if (!raw) return "info";
  const normalized = raw.trim().toLowerCase();
  if (
    normalized === "debug" ||
    normalized === "info" ||
    normalized === "warn" ||
    normalized === "error" ||
    normalized === "silent"
  ) {
    return normalized;
  }
  return "info";
}

function redactValue(value: unknown, depth = 0): unknown {
  if (depth > 5) return "[Truncated]";
  if (typeof value === "string") {
    return value.replace(BEARER_PATTERN, "Bearer [REDACTED]");
  }
  if (value instanceof Error) {
    return {
      name: value.name,
      message: value.message.replace(BEARER_PATTERN, "Bearer [REDACTED]"),
    };
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactValue(item, depth + 1));
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_KEY_PATTERN.test(k)) {
        out[k] = "[REDACTED]";
      } else {
        out[k] = redactValue(v, depth + 1);
      }
    }
    return out;
  }
  return value;
}

/**
 * Strictly stderr-only logger. Never writes to stdout so MCP JSON-RPC framing
 * over stdio is never corrupted.
 */
export function createLogger(options?: {
  level?: LogLevel;
  scope?: string;
  sink?: LoggerSink;
}): Logger {
  const sink: LoggerSink = options?.sink ?? process.stderr;
  const scope = options?.scope ?? "claude-code-wechat-webot";
  const logger: Logger = {
    level: options?.level ?? parseLogLevel(process.env["WEBOT_LOG_LEVEL"]),
    debug(message, meta) {
      emit("debug", message, meta);
    },
    info(message, meta) {
      emit("info", message, meta);
    },
    warn(message, meta) {
      emit("warn", message, meta);
    },
    error(message, meta) {
      emit("error", message, meta);
    },
  };

  function emit(
    level: Exclude<LogLevel, "silent">,
    message: string,
    meta?: Record<string, unknown>,
  ): void {
    if (LEVEL_PRIORITY[level] < LEVEL_PRIORITY[logger.level]) return;
    const entry: Record<string, unknown> = {
      ts: new Date().toISOString(),
      level,
      scope,
      msg: message.replace(BEARER_PATTERN, "Bearer [REDACTED]"),
    };
    if (meta && Object.keys(meta).length > 0) {
      entry["meta"] = redactValue(meta);
    }
    sink.write(`${JSON.stringify(entry)}\n`);
  }

  return logger;
}
