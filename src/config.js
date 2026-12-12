import path from "node:path";
import os from "node:os";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// Load .env from the project root if present. Real environment variables win.
try {
  process.loadEnvFile(path.join(ROOT, ".env"));
} catch (err) {
  if (err.code !== "ENOENT") throw err;
}

const EFFORTS = ["low", "medium", "high", "xhigh", "max"];

function int(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const n = Number.parseInt(raw, 10);
  if (!Number.isInteger(n) || n <= 0) throw new Error(`${name} must be a positive integer, got "${raw}"`);
  return n;
}

const effort = process.env.CSM_EFFORT || "high";
if (!EFFORTS.includes(effort)) {
  throw new Error(`CSM_EFFORT must be one of ${EFFORTS.join(", ")}, got "${effort}"`);
}

/** The bearer token ssh-terminal now requires: CSM_MCP_KEY wins, else ~/.ssh-terminal-mcp/api-key. */
function mcpKey() {
  if (process.env.CSM_MCP_KEY) return process.env.CSM_MCP_KEY.trim();
  try {
    return readFileSync(path.join(os.homedir(), ".ssh-terminal-mcp", "api-key"), "utf8").trim() || null;
  } catch {
    return null;
  }
}

export const config = {
  host: process.env.CSM_HOST || "0.0.0.0",
  port: int("CSM_PORT", 5555),
  password: process.env.CSM_PASSWORD || "",
  mcpUrl: process.env.CSM_MCP_URL || "http://127.0.0.1:5500/mcp",
  mcpKey: mcpKey(),
  model: process.env.CSM_MODEL || "claude-opus-5-5",
  effort,
  // Chats, runs and groups are kept here.
  dataDir: process.env.CSM_DATA_DIR || path.join(ROOT, "data"),
  // Tool output longer than this is shortened (head + tail) before it goes to the model.
  // The UI always shows the full output.
  toolResultMaxChars: int("CSM_TOOL_RESULT_MAX_CHARS", 60_000),
  // Long chats: once Claude's context passes this many tokens, old command output is cleared
  // from what it sees (the most recent results stay)…
  clearToolResultsAt: int("CSM_CLEAR_TOOL_RESULTS_AT", 80_000),
  // …and past this many, the earlier conversation is summarized. The API's minimum is 50,000.
  compactAt: Math.max(50_000, int("CSM_COMPACT_AT", 200_000)),
};
