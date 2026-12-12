import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

const LIVE_MAX_CHARS = 200_000;
const UNFINISHED = new Set(["preparing", "running", "awaiting_approval"]);
const RUN_CHAT_ID = /^(run_[a-z0-9]+)-\d+$/; // a run's per-server conversation: "<run id>-<n>"

/**
 * One conversation with Claude: either a chat the operator has directly, or one server's share
 * of a run. Holds two parallel records:
 *  - `messages`: the Anthropic API history. Append-only — earlier entries are never edited,
 *    because Claude's thinking blocks are bound to the exact prefix that produced them.
 *  - `items`: the transcript the browser renders (user text, Claude's text, tool cards, notices).
 * Every change to `items` is broadcast to subscribed browsers over SSE.
 */
export class Conversation {
  constructor(id = randomUUID().slice(0, 8)) {
    this.id = id;
    this.kind = "chat"; // "chat" | "run"
    this.runId = null;
    this.target = null; // the one server a run conversation works on
    this.outcome = null; // { status, summary } reported by a run conversation
    this.autoApprove = {}; // run-level pre-approvals: { reboot, flagged }
    this.title = "New chat";
    this.createdAt = Date.now();
    this.updatedAt = this.createdAt;
    this.items = [];
    this.messages = [];
    this.system = null; // fixed on the first turn
    this.tools = null; // fixed on the first turn
    this.validators = null;
    this.approvalMode = "auto"; // "auto" | "ask"
    this.planMode = false; // plan first: Claude proposes a plan and waits for approval before changing anything
    this.planGate = "open"; // this turn: "locked" until a plan is approved, then "approved"; "open" when plan first is off
    this.notesSeen = {}; // server name -> updatedAt of the notes already put in Claude's context
    this.operatorEvents = []; // things the operator did that Claude should hear about with the next message
    this.compactions = 0; // times the API summarized this conversation
    this.context = 0; // tokens in Claude's context at the last step
    this.running = false;
    this.abort = null;
    this.interrupted = false;
    this.usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    this.approvals = new Map(); // tool_use id -> { resolve, info }
    this.approvalNotes = new Map(); // tool_use id -> note the operator sent with their answer
    this.subscribers = new Set();
    this.persist = null; // set by the store: writes this conversation to disk
    this.onPending = null; // set by a run: called when an approval starts or stops waiting
    this.onIdle = null; // set by the store: called when the last viewer leaves
  }

  toJSON() {
    const { id, kind, runId, target, outcome, title, createdAt, updatedAt, items, messages, system, tools, approvalMode, planMode, autoApprove, usage, context, compactions, notesSeen, operatorEvents, interrupted } = this;
    return { id, kind, runId, target, outcome, title, createdAt, updatedAt, items, messages, system, tools, approvalMode, planMode, autoApprove, usage, context, compactions, notesSeen, operatorEvents, interrupted };
  }

  /** Rebuild a conversation saved earlier, closing off anything it was in the middle of. */
  static fromJSON(data) {
    const conv = Object.assign(new Conversation(data.id), data);
    for (const item of conv.items) {
      if (item.type === "tool" && UNFINISHED.has(item.status)) {
        Object.assign(item, { status: "cancelled", isError: true, output: "Interrupted: the app restarted before this finished.", live: undefined });
        conv.interrupted = true;
      }
    }
    // Every tool call in the history needs a result before the conversation can continue.
    const last = conv.messages.at(-1);
    const dangling = last?.role === "assistant" && Array.isArray(last.content) ? last.content.filter((b) => b.type === "tool_use") : [];
    if (dangling.length) {
      conv.messages.push({
        role: "user",
        content: dangling.map((b) => ({
          type: "tool_result",
          tool_use_id: b.id,
          is_error: true,
          content: "Interrupted: the console restarted before this call finished. It may or may not have run on the server.",
        })),
      });
      conv.interrupted = true;
    }
    return conv;
  }

  /** Save the current state to disk (after each completed step, so a restart loses little). */
  checkpoint() {
    this.persist?.();
  }

  summary() {
    return { id: this.id, title: this.title, running: this.running, updatedAt: this.updatedAt };
  }

  snapshot() {
    return {
      ev: "snapshot",
      id: this.id,
      kind: this.kind,
      runId: this.runId,
      target: this.target,
      title: this.title,
      items: this.items,
      running: this.running,
      approvalMode: this.approvalMode,
      planMode: this.planMode,
      allowReboot: Boolean(this.autoApprove.reboot),
      usage: this.usage,
      context: this.context,
    };
  }

  // ---- broadcasting -------------------------------------------------------------------------

  subscribe(res) {
    res.write(`data: ${JSON.stringify(this.snapshot())}\n\n`);
    this.subscribers.add(res);
    return () => {
      this.subscribers.delete(res);
      if (this.subscribers.size === 0) this.onIdle?.();
    };
  }

  #emit(event) {
    this.updatedAt = Date.now();
    if (this.subscribers.size === 0) return;
    const frame = `data: ${JSON.stringify(event)}\n\n`;
    for (const res of this.subscribers) res.write(frame);
  }

  // ---- transcript edits ---------------------------------------------------------------------

  addItem(item) {
    const index = this.items.push(item) - 1;
    this.#emit({ ev: "add", index, item });
    return index;
  }

  appendText(index, delta) {
    const item = this.items[index];
    if (!item || !delta) return;
    item.text = (item.text ?? "") + delta;
    this.#emit({ ev: "delta", index, delta });
  }

  /** Append to a running tool's live output preview. */
  appendLive(index, delta) {
    const item = this.items[index];
    if (!item || !delta) return;
    item.live = ((item.live ?? "") + delta).slice(-LIVE_MAX_CHARS);
    this.#emit({ ev: "live", index, delta });
  }

  patchItem(index, patch) {
    const item = this.items[index];
    if (!item) return;
    Object.assign(item, patch);
    this.#emit({ ev: "patch", index, patch });
  }

  toolIndex(toolUseId) {
    return this.items.findLastIndex((it) => it.type === "tool" && it.id === toolUseId);
  }

  /** Drop transcript items from `length` on (used to discard a failed or refused attempt). */
  truncateItems(length) {
    if (this.items.length <= length) return;
    this.items.length = length;
    this.#emit({ ev: "truncate", length });
  }

  setTitle(title) {
    this.title = title;
    this.#emit({ ev: "meta", title });
  }

  setApprovalMode(mode) {
    const next = mode === "ask" ? "ask" : "auto";
    if (next === this.approvalMode) return;
    this.approvalMode = next;
    this.#emit({ ev: "meta", approvalMode: this.approvalMode });
    this.checkpoint();
  }

  /** Plan first: Claude investigates, proposes a plan, and changes nothing until it is approved. */
  setPlanMode(on) {
    const next = Boolean(on);
    if (next === this.planMode) return;
    this.planMode = next;
    this.#emit({ ev: "meta", planMode: next });
    this.checkpoint();
  }

  /** Let this chat reboot servers without stopping for the per-reboot approval (opt-in, off by default). */
  setAllowReboot(on) {
    const next = Boolean(on);
    if (next === Boolean(this.autoApprove.reboot)) return;
    this.autoApprove = { ...this.autoApprove, reboot: next };
    this.#emit({ ev: "meta", allowReboot: next });
    this.checkpoint();
  }

  addUsage(usage) {
    if (!usage) return;
    const add = (u) => {
      this.usage.input += u.input_tokens ?? 0;
      this.usage.output += u.output_tokens ?? 0;
      this.usage.cacheRead += u.cache_read_input_tokens ?? 0;
      this.usage.cacheWrite += u.cache_creation_input_tokens ?? 0;
    };
    // The top-level counts leave out the work of summarizing the conversation (compaction).
    add(usage);
    const iterations = Array.isArray(usage.iterations) ? usage.iterations : [];
    for (const step of iterations) if (step.type === "compaction") add(step);
    // How full Claude's context is: the input of the last sampling step.
    const last = iterations.filter((step) => step.type === "message").at(-1) ?? usage;
    this.context = (last.input_tokens ?? 0) + (last.cache_read_input_tokens ?? 0) + (last.cache_creation_input_tokens ?? 0);
    this.#emit({ ev: "meta", usage: this.usage, context: this.context });
  }

  // ---- run lifecycle ------------------------------------------------------------------------

  begin() {
    this.running = true;
    this.abort = new AbortController();
    this.#emit({ ev: "state", running: true });
    return this.abort.signal;
  }

  end() {
    this.running = false;
    this.abort = null;
    this.#denyAll();
    this.#emit({ ev: "state", running: false });
    this.checkpoint();
  }

  stop() {
    if (!this.running) return false;
    this.interrupted = true;
    this.abort?.abort();
    this.#denyAll();
    return true;
  }

  #denyAll() {
    if (this.approvals.size === 0) return;
    for (const { resolve } of this.approvals.values()) resolve(false);
    this.approvals.clear();
    this.approvalNotes.clear();
    this.onPending?.();
  }

  /**
   * Wait for the operator's answer about one tool call. `info` describes it for whoever shows
   * the question. Resolves true (run it) or false (declined, or the turn was stopped).
   */
  waitForApproval(toolUseId, info = {}) {
    return new Promise((resolve) => {
      this.approvals.set(toolUseId, { resolve, info: { toolUseId, ...info } });
      this.onPending?.();
    });
  }

  resolveApproval(toolUseId, approved, note = "") {
    const entry = this.approvals.get(toolUseId);
    if (!entry) return false;
    this.approvals.delete(toolUseId);
    const text = typeof note === "string" ? note.trim().slice(0, 4000) : "";
    if (text) this.approvalNotes.set(toolUseId, text);
    entry.resolve(Boolean(approved));
    this.onPending?.();
    return true;
  }

  /** The note the operator sent with their answer about one tool call, if any (read once). */
  takeApprovalNote(toolUseId) {
    const note = this.approvalNotes.get(toolUseId) ?? "";
    this.approvalNotes.delete(toolUseId);
    return note;
  }

  /** Something the operator did outside the conversation that Claude should hear about. */
  tellClaude(event) {
    this.operatorEvents.push(event);
    this.checkpoint();
  }

  /** The tool calls currently waiting for an answer. */
  pendingApprovals() {
    return [...this.approvals.values()].map((entry) => entry.info);
  }

  close() {
    this.stop();
    for (const res of this.subscribers) res.end();
    this.subscribers.clear();
  }
}

/**
 * All conversations. Chats are few: they stay in memory and are mirrored to one JSON file each.
 * Run conversations can number in the thousands: they live on disk under their run's folder and
 * are in memory only while they are working or someone is looking at them.
 */
export class ConversationStore {
  #map = new Map();
  #writes = new Map(); // conversation id -> promise of its last write, so writes never overlap

  constructor({ chatsDir, runsDir }) {
    this.chatsDir = chatsDir;
    this.runsDir = runsDir;
  }

  #fileFor(id) {
    const run = id.match(RUN_CHAT_ID);
    return run ? path.join(this.runsDir, run[1], "chats", `${id}.json`) : path.join(this.chatsDir, `${id}.json`);
  }

  /** Load the operator's chats. Run conversations are loaded on demand by open(). */
  async load() {
    await fs.mkdir(this.chatsDir, { recursive: true });
    for (const name of await fs.readdir(this.chatsDir)) {
      if (!name.endsWith(".json")) continue;
      try {
        this.#adopt(Conversation.fromJSON(JSON.parse(await fs.readFile(path.join(this.chatsDir, name), "utf8"))));
      } catch (err) {
        console.warn(`Skipping unreadable chat file ${name}: ${err.message}`);
      }
    }
    return this.#map.size;
  }

  #adopt(conv) {
    conv.persist = () => this.#save(conv);
    if (conv.kind === "run") conv.onIdle = () => this.release(conv);
    this.#map.set(conv.id, conv);
    return conv;
  }

  #save(conv) {
    if (conv.items.length === 0) return; // nothing worth keeping yet
    const file = this.#fileFor(conv.id);
    const previous = this.#writes.get(conv.id) ?? Promise.resolve();
    const next = previous
      .then(async () => {
        await fs.mkdir(path.dirname(file), { recursive: true });
        await fs.writeFile(`${file}.tmp`, JSON.stringify(conv));
        await fs.rename(`${file}.tmp`, file);
      })
      .catch((err) => console.warn(`Could not save conversation ${conv.id}: ${err.message}`))
      .finally(() => {
        if (this.#writes.get(conv.id) === next) this.#writes.delete(conv.id);
      });
    this.#writes.set(conv.id, next);
  }

  /** A new chat for the operator. */
  create() {
    return this.#adopt(new Conversation());
  }

  /** A new conversation for one server of a run. */
  createForRun(runId, index, target, title) {
    const conv = new Conversation(`${runId}-${index}`);
    Object.assign(conv, { kind: "run", runId, target, title });
    return this.#adopt(conv);
  }

  /** A conversation that is already in memory. */
  get(id) {
    return this.#map.get(id);
  }

  /** A conversation by id, reading it from disk if it is not in memory. */
  async open(id) {
    const loaded = this.#map.get(id);
    if (loaded) return loaded;
    if (!/^[\w-]+$/.test(id)) return null;
    await this.#writes.get(id); // let a write in flight finish before reading it back
    if (this.#map.has(id)) return this.#map.get(id);
    try {
      return this.#adopt(Conversation.fromJSON(JSON.parse(await fs.readFile(this.#fileFor(id), "utf8"))));
    } catch {
      return null;
    }
  }

  /** Let go of a run conversation nobody is using; it stays on disk. */
  release(conv) {
    if (conv.kind !== "run" || conv.running || conv.subscribers.size > 0) return;
    conv.persist?.();
    this.#map.delete(conv.id);
  }

  /** The operator's chats, most recent first. */
  list() {
    return [...this.#map.values()]
      .filter((c) => c.kind === "chat")
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .map((c) => c.summary());
  }

  delete(id) {
    const conv = this.#map.get(id);
    if (!conv) return false;
    conv.close();
    conv.persist = null; // a turn that is still winding down must not write the file back
    this.#map.delete(id);
    const pending = this.#writes.get(id) ?? Promise.resolve();
    pending.then(() => fs.rm(this.#fileFor(id), { force: true })).catch(() => {});
    return true;
  }

  /** Drop every in-memory conversation of a run (its folder is removed by the run manager). */
  forgetRun(runId) {
    for (const [id, conv] of this.#map) {
      if (conv.runId === runId) {
        conv.close();
        conv.persist = null;
        this.#map.delete(id);
      }
    }
  }
}
