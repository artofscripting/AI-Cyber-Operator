import express from "express";
import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";
import { config, ROOT } from "./src/config.js";
import { McpBridge } from "./src/mcp.js";
import { ConversationStore } from "./src/conversations.js";
import { Agent } from "./src/agent.js";
import { opsRouter } from "./src/ops.js";
import { HostDirectory } from "./src/directory.js";
import { Fleet } from "./src/fleet.js";
import { RunManager } from "./src/runs.js";
import { NotesStore, NOTES_MAX_CHARS } from "./src/notes.js";
import { FileChanges, ConflictError } from "./src/changes.js";

const mcp = new McpBridge(config.mcpUrl, { apiKey: config.mcpKey });
const directory = new HostDirectory(mcp);
const fleet = new Fleet(path.join(config.dataDir, "fleet.json"));
await fleet.load();
const notes = new NotesStore(path.join(config.dataDir, "notes"));
await notes.load();
const changes = new FileChanges({ dir: path.join(config.dataDir, "changes"), mcp });
await changes.load();
const conversations = new ConversationStore({ chatsDir: path.join(config.dataDir, "chats"), runsDir: path.join(config.dataDir, "runs") });
const restoredChats = await conversations.load();
const agent = new Agent({ mcp, config, directory, fleet, notes, changes });
const runs = new RunManager({ dir: path.join(config.dataDir, "runs"), conversations, agent, mcp, directory, fleet });
const restoredRuns = await runs.load();

const app = express();
app.disable("x-powered-by");

// ---- access control ---------------------------------------------------------------------------

if (config.password) {
  const expected = Buffer.from(config.password);
  app.use((req, res, next) => {
    const header = req.headers.authorization ?? "";
    const [scheme, encoded] = header.split(" ");
    if (scheme === "Basic" && encoded) {
      const decoded = Buffer.from(encoded, "base64").toString();
      const given = Buffer.from(decoded.slice(decoded.indexOf(":") + 1));
      if (given.length === expected.length && crypto.timingSafeEqual(given, expected)) return next();
    }
    res.set("WWW-Authenticate", 'Basic realm="AI Cyber Operator", charset="UTF-8"').status(401).send("Authentication required.");
  });
}

// Refuse state-changing requests that another website's page makes from the operator's browser.
app.use((req, res, next) => {
  if (req.method === "GET" || req.method === "HEAD") return next();
  const origin = req.headers.origin;
  if (origin) {
    let originHost;
    try {
      originHost = new URL(origin).host;
    } catch {
      originHost = null;
    }
    if (originHost !== req.headers.host) return res.status(403).json({ error: "Cross-origin request refused." });
  }
  next();
});

app.use(express.json({ limit: "1mb" }));

// ---- status, servers, terminal and the rest of the operator's tools -----------------------------

app.get("/api/status", async (_req, res) => {
  res.json({
    mcp: await mcp.status(),
    claude: {
      model: config.model,
      effort: config.effort,
      keyConfigured: Boolean(process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN),
    },
  });
});

app.use("/api", opsRouter({ mcp, directory, fleet, notes }));

// ---- what Claude has learned about each server ----------------------------------------------------

app.get("/api/notes/:name", (req, res) => {
  res.json({ ...notes.get(req.params.name), max: NOTES_MAX_CHARS });
});

app.put("/api/notes/:name", (req, res) => {
  if (typeof req.body?.text !== "string") return res.status(400).json({ error: "text is required." });
  try {
    res.json({ ...notes.set(req.params.name, req.body.text), max: NOTES_MAX_CHARS });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// ---- file changes Claude made: diffs and undo ------------------------------------------------------

app.get("/api/changes/:id", async (req, res) => {
  try {
    const record = await changes.get(req.params.id);
    if (!record) return res.status(404).json({ error: "No such change." });
    const { connectionId: _unused, ...shown } = record;
    res.json(shown);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post("/api/changes/:id/undo", async (req, res) => {
  let summary;
  try {
    summary = await changes.undo(req.params.id, { force: req.body?.force === true });
  } catch (err) {
    return res.status(err instanceof ConflictError ? 409 : 400).json({ error: err.message, conflict: err instanceof ConflictError });
  }
  // Show it in the chat where the change was made, and tell Claude with the next message.
  const conv = summary.convId ? await conversations.open(summary.convId) : null;
  if (conv) {
    const index = conv.toolIndex(summary.toolUseId);
    if (index !== -1) conv.patchItem(index, { change: { ...conv.items[index].change, status: "undone" } });
    const where = `${summary.path}${summary.server ? ` on ${summary.server}` : ""}`;
    conv.addItem({ type: "notice", level: "info", text: `You undid Claude's change to ${where}. The file is back to how it was before.` });
    conv.tellClaude(`undid your change to ${where}: the file is back to the version from before that change.`);
  }
  res.json(summary);
});

// ---- chats ------------------------------------------------------------------------------------

/** The conversation a request is about: a chat, or one server's share of a run (read from disk if need be). */
async function getConversation(req, res) {
  const conv = await conversations.open(req.params.id);
  if (!conv) res.status(404).json({ error: "No such chat." });
  return conv;
}

app.get("/api/conversations", (_req, res) => res.json({ conversations: conversations.list() }));

app.post("/api/conversations", (_req, res) => res.json(conversations.create().summary()));

app.delete("/api/conversations/:id", (req, res) => {
  res.json({ deleted: conversations.delete(req.params.id) });
});

/** Live transcript: a snapshot first, then incremental events. Reconnects just get a new snapshot. */
app.get("/api/conversations/:id/stream", async (req, res) => {
  const conv = await getConversation(req, res);
  if (!conv) return;
  res.set({
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });
  res.flushHeaders();
  const unsubscribe = conv.subscribe(res);
  const heartbeat = setInterval(() => res.write(": keep-alive\n\n"), 20_000);
  req.on("close", () => {
    clearInterval(heartbeat);
    unsubscribe();
  });
});

const strings = (value) => (Array.isArray(value) ? value.filter((v) => typeof v === "string" && v) : []);

app.post("/api/conversations/:id/messages", async (req, res) => {
  const conv = await getConversation(req, res);
  if (!conv) return;
  const text = typeof req.body?.text === "string" ? req.body.text.trim() : "";
  if (!text) return res.status(400).json({ error: "Message is empty." });
  if (conv.running) return res.status(409).json({ error: "Claude is still working on the previous message. Stop it first or wait." });
  let targets = strings(req.body?.targets);
  let groups = strings(req.body?.groups).filter((name) => fleet.hasGroup(name));
  if (conv.kind === "run") {
    // A run conversation belongs to one server, whatever is ticked in the sidebar.
    targets = [conv.target];
    groups = [];
  } else {
    try {
      const { byName } = await directory.list();
      targets = fleet.resolve({ servers: targets, groups }, new Set(byName.keys()));
    } catch {
      // ssh-terminal is unreachable; the turn itself will say so
    }
    if (req.body?.approvalMode) conv.setApprovalMode(req.body.approvalMode);
    if (typeof req.body?.allowReboot === "boolean") conv.setAllowReboot(req.body.allowReboot);
    if (typeof req.body?.planMode === "boolean") conv.setPlanMode(req.body.planMode);
  }
  if (conv.items.length === 0) conv.setTitle(text.length > 60 ? `${text.slice(0, 57)}…` : text);
  conv.addItem({ type: "user", text, targets: groups.length ? groups.map((g) => `group ${g}`) : targets.slice(0, 12).concat(targets.length > 12 ? [`+${targets.length - 12} more`] : []) });
  conv.checkpoint();
  agent.run(conv, { text, targets, groups }); // runs in the background; progress goes out over the stream
  res.status(202).json({ ok: true });
});

app.post("/api/conversations/:id/stop", async (req, res) => {
  const conv = await getConversation(req, res);
  if (!conv) return;
  res.json({ stopped: conv.stop() });
});

app.post("/api/conversations/:id/settings", async (req, res) => {
  const conv = await getConversation(req, res);
  if (!conv) return;
  if (req.body?.approvalMode) conv.setApprovalMode(req.body.approvalMode);
  if (typeof req.body?.allowReboot === "boolean" && conv.kind !== "run") conv.setAllowReboot(req.body.allowReboot);
  if (typeof req.body?.planMode === "boolean" && conv.kind !== "run") conv.setPlanMode(req.body.planMode);
  res.json({ approvalMode: conv.approvalMode, allowReboot: Boolean(conv.autoApprove.reboot), planMode: conv.planMode });
});

app.post("/api/conversations/:id/approvals/:toolId", async (req, res) => {
  const conv = await getConversation(req, res);
  if (!conv) return;
  const found = conv.resolveApproval(req.params.toolId, req.body?.approve === true, req.body?.note);
  if (!found) return res.status(409).json({ error: "That action is no longer waiting for approval." });
  res.json({ ok: true });
});

// ---- runs: one task across many servers ----------------------------------------------------------

const getRun = (req, res) => {
  const run = runs.get(req.params.id);
  if (!run) res.status(404).json({ error: "No such run." });
  return run;
};

app.get("/api/runs", (_req, res) => res.json({ runs: runs.list() }));

app.post("/api/runs", async (req, res) => {
  try {
    const run = await runs.create({
      task: req.body?.task,
      servers: strings(req.body?.targets),
      groups: strings(req.body?.groups),
      options: req.body?.options ?? {},
    });
    res.status(201).json(runs.summary(run));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

/** A run's live state: every server's row first, then changes as they happen. */
app.get("/api/runs/:id/stream", (req, res) => {
  if (!getRun(req, res)) return;
  res.set({ "Content-Type": "text/event-stream", "Cache-Control": "no-cache, no-transform", Connection: "keep-alive", "X-Accel-Buffering": "no" });
  res.flushHeaders();
  const unsubscribe = runs.subscribe(req.params.id, res);
  const heartbeat = setInterval(() => res.write(": keep-alive\n\n"), 20_000);
  req.on("close", () => {
    clearInterval(heartbeat);
    unsubscribe?.();
  });
});

app.post("/api/runs/:id/pause", (req, res) => getRun(req, res) && res.json({ ok: true, done: runs.pause(req.params.id) }));
app.post("/api/runs/:id/resume", (req, res) => getRun(req, res) && res.json({ ok: true, done: runs.resume(req.params.id) }));
app.post("/api/runs/:id/stop", (req, res) => getRun(req, res) && res.json({ ok: true, done: runs.stop(req.params.id) }));

app.post("/api/runs/:id/retry", (req, res) => {
  if (!getRun(req, res)) return;
  const scope = Array.isArray(req.body?.scope) ? strings(req.body.scope) : typeof req.body?.scope === "string" ? req.body.scope : "unfinished";
  res.json({ queued: runs.retry(req.params.id, { scope, text: req.body?.text }) });
});

app.post("/api/runs/:id/options", (req, res) => {
  if (!getRun(req, res)) return;
  runs.setOptions(req.params.id, req.body ?? {});
  res.json({ ok: true });
});

app.post("/api/runs/:id/approvals", (req, res) => {
  if (!getRun(req, res)) return;
  const servers = Array.isArray(req.body?.servers) ? strings(req.body.servers) : undefined;
  res.json({ answered: runs.approve(req.params.id, { approve: req.body?.approve === true, servers, remember: req.body?.remember === true }) });
});

app.delete("/api/runs/:id", async (req, res) => {
  try {
    res.json({ deleted: await runs.delete(req.params.id) });
  } catch (err) {
    res.status(409).json({ error: err.message });
  }
});

// ---- static UI --------------------------------------------------------------------------------

// The standalone, single-file version of the console (it talks to the AI endpoint and ssh-terminal
// straight from the browser), behind the same password as the rest.
app.get(["/standalone", "/standalone.html"], (_req, res) => res.sendFile(path.join(ROOT, "standalone.html")));

// The terminal emulator is served from node_modules so the UI works without internet access.
app.use("/vendor/xterm", express.static(path.join(ROOT, "node_modules", "@xterm", "xterm")));
app.use("/vendor/xterm-addon-fit", express.static(path.join(ROOT, "node_modules", "@xterm", "addon-fit")));
app.use(express.static(path.join(ROOT, "public"), { extensions: ["html"] }));

app.use((req, res) => {
  if (req.path.startsWith("/api/")) return res.status(404).json({ error: "Not found." });
  res.status(404).send("Not found.");
});

const server = app.listen(config.port, config.host, async () => {
  const urls = [`http://localhost:${config.port}`];
  if (config.host === "0.0.0.0") {
    for (const addrs of Object.values(os.networkInterfaces())) {
      for (const a of addrs ?? []) if (a.family === "IPv4" && !a.internal) urls.push(`http://${a.address}:${config.port}`);
    }
  }
  console.log(`AI Cyber Operator listening on ${config.host}:${config.port}`);
  for (const url of urls) console.log(`  ${url}`);
  const status = await mcp.status();
  console.log(
    status.ok
      ? `ssh-terminal MCP: connected (${status.server?.name ?? "server"} ${status.server?.version ?? ""}, ${status.toolCount} tools) at ${config.mcpUrl}`
      : `ssh-terminal MCP: NOT reachable at ${config.mcpUrl}. ${status.error}`,
  );
  console.log(`Claude: ${config.model}, effort ${config.effort}; old command output cleared past ${config.clearToolResultsAt.toLocaleString()} tokens, chats summarized past ${config.compactAt.toLocaleString()}`);
  if (restoredChats || restoredRuns) console.log(`Restored ${restoredChats} chat${restoredChats === 1 ? "" : "s"} and ${restoredRuns} run${restoredRuns === 1 ? "" : "s"} from ${config.dataDir}`);
  if (config.host !== "127.0.0.1" && config.host !== "localhost" && !config.password) {
    console.log("Warning: the UI is reachable from the network without a password. Set CSM_PASSWORD in .env to require one.");
  }
});

server.on("error", (err) => {
  console.error(err.code === "EADDRINUSE" ? `Port ${config.port} is already in use.` : err);
  process.exit(1);
});
