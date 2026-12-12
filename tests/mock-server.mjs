// Test double for the standalone page: serves the page, a fake OpenAI-compatible AI endpoint, a
// fake ssh-terminal MCP server (/mcp) and a fake GraphMCP (/graph). Nothing here touches a real
// server. GET /log shows what the page sent; POST /reset clears it.
//   node tests/mock-server.mjs [standalone.html] [port]
import http from "node:http";
import fs from "node:fs";
import crypto from "node:crypto";

const [page = new URL("../standalone.html", import.meta.url), port = "5599"] = process.argv.slice(2);
const log = [];
const added = [];
const graphCalls = []; // every ssh_add_host call
const profiles = new Set(["web-01"]); // every AI request, for the test to inspect
let sessions = 0;
let inFlight = 0, maxInFlight = 0;

const TOOLS = [
  { name: "ssh_connect", description: "Connect to a saved profile.", inputSchema: { type: "object", properties: { profile: { type: "string" } } } },
  { name: "ssh_exec", description: "Run a command.", inputSchema: { type: "object", properties: { connectionId: { type: "string" }, command: { type: "string" } } } },
  { name: "ssh_vault_get", description: "Must never reach the AI.", inputSchema: { type: "object", properties: {} } },
];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const readBody = (req) => new Promise((resolve) => { let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => resolve(b)); });
const cors = { "access-control-allow-origin": "*", "access-control-allow-headers": "*", "access-control-expose-headers": "mcp-session-id" };
const json = (res, code, obj, extra = {}) => { res.writeHead(code, { "content-type": "application/json", ...cors, ...extra }); res.end(JSON.stringify(obj)); };

http.createServer(async (req, res) => {
  if (req.method === "OPTIONS") { res.writeHead(204, cors); return res.end(); }
  const url = new URL(req.url, "http://x");
  if (req.method === "GET" && url.pathname === "/") { res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" }); return res.end(fs.readFileSync(page)); }
  if (req.method === "GET" && url.pathname === "/log") return json(res, 200, { log, sessions, maxInFlight, added, profiles: [...profiles], graphCalls });
  if (req.method === "POST" && url.pathname === "/reset") { log.length = 0; maxInFlight = 0; return json(res, 200, {}); }

  if (req.method === "POST" && url.pathname === "/v1/chat/completions") {
    const raw = await readBody(req), body = JSON.parse(raw);
    const msgs = body.messages, last = msgs.at(-1);
    const prompt_tokens = Math.ceil(raw.length / 4);
    log.push({ system: msgs[0].content, roles: msgs.map((m) => m.role), users: msgs.filter((m) => m.role === "user").map((m) => m.content), tools: (body.tools || []).map((t) => t.function.name), toolChars: JSON.stringify(body.tools || []).length, loaderDesc: ((body.tools || []).find((t) => t.function.name === "load_tools") || {}).function?.description, max_tokens: body.max_tokens, prompt_tokens });
    const reply = (message, completion_tokens) => json(res, 200, { choices: [{ message }], ...(url.searchParams.has("nousage") ? {} : { usage: { prompt_tokens, completion_tokens } }) });
    if (last.role === "user" && last.content.includes("<transcript>")) {
      if (last.content.includes("FAILSUMMARY")) return json(res, 500, { error: "summary exploded" });
      await sleep(600);
      return reply({ role: "assistant", content: "## Handoff\n- Operator asked for sleeps on **web-01**.\n- Nothing changed on the server." }, 30);
    }
    const names = (body.tools || []).map((t) => t.function.name);
    const call = (name, args) => reply({ role: "assistant", content: "", tool_calls: [{ id: "call_" + crypto.randomUUID().slice(0, 8), type: "function", function: { name, arguments: JSON.stringify(args) } }] }, 10);
    const wantsChart = msgs.filter((m) => m.role === "user").at(-1)?.content.includes("chart");
    if (wantsChart && last.role !== "assistant") {
      const drew = msgs.some((m) => m.role === "assistant" && (m.tool_calls || []).some((c) => c.function.name.endsWith("create_line_chart")));
      if (!drew && names.includes("mcp0_create_line_chart")) return call("mcp0_create_line_chart", { title: "load" });
      if (!drew && names.includes("load_tools")) return call("load_tools", { server: "mcp0" });
      if (drew) return reply({ role: "assistant", content: "**Load** https://example.test/chart.png" }, 10);
    }
    if (last.role === "user") {
      const m = last.content.match(/sleep (\d+)/);
      if (m) return reply({ role: "assistant", content: "Running it.", tool_calls: [{ id: "call_" + crypto.randomUUID().slice(0, 8), type: "function", function: { name: "ssh_exec", arguments: JSON.stringify({ connectionId: "c1", command: `sleep ${m[1]}` }) } }] }, 25);
      return reply({ role: "assistant", content: `Echo: ${last.content}. I can see ${msgs.filter((x) => x.role === "user").length} operator message(s).` }, 20);
    }
    if (last.role === "tool") return reply({ role: "assistant", content: "Done: " + last.content.slice(0, 60) }, 15);
    return reply({ role: "assistant", content: "?" }, 1);
  }

  if (req.method === "POST" && url.pathname === "/graph") {
    const msg = JSON.parse(await readBody(req));
    if (msg.method === "initialize") return json(res, 200, { jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "graph", version: "1" } } }, { "mcp-session-id": "g-" + Date.now() });
    if (msg.id === undefined) { res.writeHead(202, cors); return res.end(); }
    const big = (n) => ({ type: "object", properties: Object.fromEntries(Array.from({ length: 60 }, (_, k) => ["opt" + k, { type: "string", description: "A styling option that is described at some length so the schema is big. ".repeat(1) }])) });
    if (msg.method === "tools/list") return json(res, 200, { jsonrpc: "2.0", id: msg.id, result: { tools: ["create_line_chart", "create_bar_chart", "create_map", "create_network_graph"].map((n) => ({ name: n, description: "Draws a " + n.slice(7), inputSchema: big(n), annotations: { readOnlyHint: true } })) } });
    if (msg.method === "tools/call") { graphCalls.push(msg.params.name); return json(res, 200, { jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "https://example.test/chart.png" }] } }); }
  }
  if (req.method === "POST" && url.pathname === "/mcp") {
    const msg = JSON.parse(await readBody(req));
    const sid = req.headers["mcp-session-id"];
    if (msg.method === "initialize") { sessions++; return json(res, 200, { jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "mock", version: "1" } } }, { "mcp-session-id": "sess-" + sessions }); }
    if (msg.id === undefined) { res.writeHead(202, cors); return res.end(); }
    if (msg.method === "tools/list") return json(res, 200, { jsonrpc: "2.0", id: msg.id, result: { tools: TOOLS } });
    if (msg.method === "tools/call") {
      const { name, arguments: args } = msg.params;
      let text = "ok";
      if (name === "ssh_list_hosts") text = JSON.stringify({ hosts: [...profiles].map((n) => ({ name: n })) });
      if (name === "ssh_add_host") {
        added.push(args);
        if (args.name === "bad-one") return json(res, 200, { jsonrpc: "2.0", id: msg.id, result: { isError: true, content: [{ type: "text", text: "host is not a valid address" }] } });
        profiles.add(args.name); text = JSON.stringify({ profile: { name: args.name } });
      }
      if (name === "ssh_connect") text = JSON.stringify({ connection: { id: "c1" } });
      if (name === "ssh_exec") {
        const m = String(args.command).match(/sleep (\d+)/);
        inFlight++; maxInFlight = Math.max(maxInFlight, inFlight);
        if (m) await sleep(Number(m[1]) * 1000);
        inFlight--;
        text = String(args.command).startsWith("sh -c 'uname") ? "Linux 6.1.0 x86_64\n__OSREL__\nID=debian\nVERSION_ID=\"12\"\nPRETTY_NAME=\"Debian GNU/Linux 12\"\n__SWVERS__\n__RH__\n__ALP__\n__FB__\n__END__" : JSON.stringify({ stdout: `slept via ${sid}\n` + "x".repeat(4000), exitCode: 0 });
      }
      return json(res, 200, { jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text }] } });
    }
    return json(res, 200, { jsonrpc: "2.0", id: msg.id, error: { message: "unknown method" } });
  }
  res.writeHead(404, cors); res.end("not found");
}).listen(Number(port), "127.0.0.1", () => console.log("mock on http://127.0.0.1:" + port));
