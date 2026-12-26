import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const EXCLUDED_DIRS = new Set(["node_modules", ".git", "dist"]);

// Construct forbidden tokens via concatenation so this test file contains zero literal matches.
const FORBIDDEN_TOKENS: string[] = [
  ["wechat", "webot", "service"].join("-"),
  ["wechat", "webot", "relay"].join("-"),
  ["wechat", "webot", "admin"].join("-"),
  ["wechat", "webot", "slim", "client"].join("-"),
  ["wechat", "webot", "deployment"].join("-"),
  ["wechat", "webot", "portal"].join("-"),
  ["wechat", "webot", "dashboard"].join("-"),
  ["wechat", "webot", "tests"].join("-"),
  ["inner", "api"].join(""),
  ["admin", "api"].join(""),
  ["matrix", "wechat"].join("."),
  ["wechatwebot", "dev"].join("."),
  ["webot", "localhost"].join("."),
  ["code", "qiming", "cloud"].join("."),
  ["MANAGED", "API", "KEY"].join("_"),
  ["X", "Webot", "Cloud", "Call"].join("-"),
  ["webot", "message", "store"].join("-"),
  ["SQL", "Cipher"].join(""),
  ["/Users", "mickemin"].join("/"),
];

async function collectFiles(dir: string): Promise<string[]> {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    if (EXCLUDED_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await collectFiles(full)));
    } else if (entry.isFile()) {
      files.push(full);
    }
  }
  return files;
}

describe("third-party repository isolation", () => {
  it("contains zero references to internal repositories, endpoints, or local user paths", async () => {
    const files = await collectFiles(REPO_ROOT);
    expect(files.length).toBeGreaterThan(0);

    const violations: string[] = [];
    for (const file of files) {
      const content = await fs.readFile(file, "utf8");
      const lower = content.toLowerCase();
      const rel = path.relative(REPO_ROOT, file);
      for (const token of FORBIDDEN_TOKENS) {
        if (lower.includes(token.toLowerCase())) {
          violations.push(`${rel} contains forbidden token "${token}"`);
        }
      }
    }

    expect(violations).toEqual([]);
  });
});
