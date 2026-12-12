import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Agent, fetch as undiciFetch } from "undici";

// SSH work can block for many minutes (a long ssh_shell_wait, a big SFTP transfer). The default
// fetch gives up after 5 minutes without bytes, so use a dispatcher with those timers off and
// rely on the per-call MCP timeout below instead.
const dispatcher = new Agent({ headersTimeout: 0, bodyTimeout: 0 });
const patientFetch = (url, init) => undiciFetch(url, { ...init, dispatcher });

const MIN_TIMEOUT_MS = 120_000;
const TRANSFER_TIMEOUT_MS = 30 * 60_000;
const TRANSFER_TOOLS = new Set(["sftp_upload", "sftp_download"]);

/** How long to give one tool call before giving up on the MCP request. */
function timeoutFor(name, args) {
  if (TRANSFER_TOOLS.has(name)) return TRANSFER_TIMEOUT_MS;
  const requested = Math.max(Number(args?.timeoutMs) || 0, Number(args?.readyTimeoutMs) || 0);
  return Math.max(MIN_TIMEOUT_MS, requested + 60_000);
}

export class McpError extends Error {
  constructor(message, { cause, unreachable = false } = {}) {
    super(message, { cause });
    this.name = "McpError";
    this.unreachable = unreachable;
  }
}

/** Thin, reconnecting client for the ssh-terminal MCP server. */
export class McpBridge {
  constructor(url, { apiKey = null } = {}) {
    this.url = url;
    this.apiKey = apiKey;
    this.client = null;
    this.connecting = null;
    this.serverInfo = null;
    this.toolCache = null;
  }

  async #connect() {
    if (this.client) return this.client;
    this.connecting ??= (async () => {
      const client = new Client({ name: "ai-cyber-operator", version: "1.0.0" });
      const transport = new StreamableHTTPClientTransport(new URL(this.url), {
        fetch: patientFetch,
        requestInit: this.apiKey ? { headers: { Authorization: `Bearer ${this.apiKey}` } } : undefined,
      });
      client.onclose = () => {
        if (this.client === client) this.client = null;
      };
      client.onerror = () => {}; // surfaced through the failing request instead
      await client.connect(transport);
      this.client = client;
      this.serverInfo = client.getServerVersion() ?? null;
      return client;
    })().finally(() => {
      this.connecting = null;
    });
    return this.connecting;
  }

  #reset() {
    const old = this.client;
    this.client = null;
    this.toolCache = null;
    old?.close().catch(() => {});
  }

  async #request(fn) {
    let client;
    try {
      client = await this.#connect();
    } catch (err) {
      throw new McpError(`Cannot reach the ssh-terminal MCP server at ${this.url}: ${describe(err)}`, {
        cause: err,
        unreachable: true,
      });
    }
    try {
      return await fn(client);
    } catch (err) {
      if (err?.name === "AbortError" || err?.code === "ABORT_ERR") throw err;
      // A transport failure (server restarted, session expired) leaves the client unusable:
      // drop it so the next call starts a fresh session. The failed call is not retried here
      // because it may already have run on the remote host.
      if (isTransportError(err)) {
        this.#reset();
        throw new McpError(`Lost the ssh-terminal MCP server at ${this.url}: ${describe(err)}`, {
          cause: err,
          unreachable: true,
        });
      }
      throw err;
    }
  }

  /** Tool definitions as the MCP server reports them (cached until the connection drops). */
  async listTools({ refresh = false } = {}) {
    if (this.toolCache && !refresh) return this.toolCache;
    const { tools } = await this.#request((c) => c.listTools());
    this.toolCache = tools;
    return tools;
  }

  /**
   * Call a tool. Resolves to { text, isError } — a tool-level failure (bad host, command error
   * reported by the server) is a normal result with isError set, not a rejection.
   */
  async callTool(name, args = {}, { signal } = {}) {
    const result = await this.#request((c) =>
      c.callTool({ name, arguments: args }, undefined, {
        signal,
        timeout: timeoutFor(name, args),
        resetTimeoutOnProgress: true,
      }),
    );
    const text = (result.content ?? [])
      .map((block) => (block.type === "text" ? block.text : `[${block.type} content]`))
      .join("\n");
    return { text, isError: Boolean(result.isError) };
  }

  /** Call a tool whose result is a JSON document; throws McpError if the tool reports an error. */
  async callJson(name, args = {}, opts) {
    const { text, isError } = await this.callTool(name, args, opts);
    if (isError) throw new McpError(text || `${name} failed`);
    try {
      return JSON.parse(text);
    } catch {
      throw new McpError(`${name} returned something that is not JSON: ${text.slice(0, 200)}`);
    }
  }

  async status() {
    try {
      const tools = await this.listTools({ refresh: true });
      return { ok: true, url: this.url, server: this.serverInfo, toolCount: tools.length };
    } catch (err) {
      return { ok: false, url: this.url, error: err.message };
    }
  }
}

function isTransportError(err) {
  if (!err) return false;
  if (err.name === "StreamableHTTPError") return true;
  if (err instanceof TypeError) return true; // fetch failed
  const code = err.cause?.code ?? err.code;
  return ["ECONNREFUSED", "ECONNRESET", "EPIPE", "UND_ERR_SOCKET", "UND_ERR_CONNECT_TIMEOUT"].includes(code);
}

function describe(err) {
  const cause = err?.cause?.code || err?.cause?.message;
  return cause ? `${err.message} (${cause})` : (err?.message ?? String(err));
}
