import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

/**
 * A run carries out one task on many servers: one Claude conversation per server, a bounded
 * number at a time. The run tracks each server's status and one-line outcome; the full
 * transcripts stay in their own files and are opened on demand.
 */

const IN_FLIGHT = new Set(["running", "waiting"]);
const UNFINISHED = new Set(["failed", "attention", "stopped", "interrupted"]);
const OUTCOME_STATUS = { succeeded: "succeeded", failed: "failed", needs_attention: "attention" };

const clamp = (value, min, max, fallback) => {
  const n = Number.parseInt(value, 10);
  return Number.isInteger(n) ? Math.min(max, Math.max(min, n)) : fallback;
};

export class RunManager {
  #runs = new Map();
  #subscribers = new Map(); // run id -> Set<res>
  #timers = new Map(); // run id -> pending save timer
  #writes = new Map();

  constructor({ dir, conversations, agent, mcp, directory, fleet }) {
    Object.assign(this, { dir, conversations, agent, mcp, directory, fleet });
  }

  // ---- persistence ----------------------------------------------------------------------------

  async load() {
    await fs.mkdir(this.dir, { recursive: true });
    for (const name of await fs.readdir(this.dir)) {
      try {
        const run = JSON.parse(await fs.readFile(path.join(this.dir, name, "run.json"), "utf8"));
        // Whatever was in flight when the app stopped did not finish.
        let interrupted = false;
        for (const target of run.targets) {
          if (IN_FLIGHT.has(target.status)) {
            Object.assign(target, { status: "interrupted", summary: "The app restarted while this server was being worked on.", pending: null });
            interrupted = true;
          }
        }
        if (run.status === "running" || interrupted) {
          run.status = "paused";
          run.pauseReason = "The app restarted during this run. Resume to carry on with the servers that are left.";
        }
        this.#runs.set(run.id, run);
      } catch {
        // not a run folder
      }
    }
    return this.#runs.size;
  }

  #save(run) {
    if (this.#timers.has(run.id)) return;
    this.#timers.set(
      run.id,
      setTimeout(() => {
        this.#timers.delete(run.id);
        if (!this.#runs.has(run.id)) return;
        const file = path.join(this.dir, run.id, "run.json");
        const data = JSON.stringify(run);
        const next = (this.#writes.get(run.id) ?? Promise.resolve())
          .then(async () => {
            await fs.mkdir(path.dirname(file), { recursive: true });
            await fs.writeFile(`${file}.tmp`, data);
            await fs.rename(`${file}.tmp`, file);
          })
          .catch((err) => console.warn(`Could not save run ${run.id}: ${err.message}`));
        this.#writes.set(run.id, next);
      }, 400),
    );
  }

  // ---- reading --------------------------------------------------------------------------------

  #counts(run) {
    const counts = {};
    for (const target of run.targets) counts[target.status] = (counts[target.status] ?? 0) + 1;
    return counts;
  }

  summary(run) {
    const { id, title, task, groups, createdAt, endedAt, status, pauseReason, options, usage } = run;
    return { id, title, task, groups, createdAt, endedAt, status, pauseReason, options, usage, total: run.targets.length, counts: this.#counts(run) };
  }

  list() {
    return [...this.#runs.values()].sort((a, b) => b.createdAt - a.createdAt).map((run) => this.summary(run));
  }

  get(id) {
    return this.#runs.get(id);
  }

  subscribe(id, res) {
    const run = this.#runs.get(id);
    if (!run) return null;
    res.write(`data: ${JSON.stringify({ ev: "snapshot", run: { ...this.summary(run), targets: run.targets } })}\n\n`);
    if (!this.#subscribers.has(id)) this.#subscribers.set(id, new Set());
    this.#subscribers.get(id).add(res);
    return () => this.#subscribers.get(id)?.delete(res);
  }

  #emit(run, event) {
    const frame = `data: ${JSON.stringify(event)}\n\n`;
    for (const res of this.#subscribers.get(run.id) ?? []) res.write(frame);
  }

  #patchTarget(run, index, patch) {
    Object.assign(run.targets[index], patch);
    this.#emit(run, { ev: "target", index, patch, counts: this.#counts(run) });
    this.#save(run);
  }

  #patchRun(run, patch) {
    Object.assign(run, patch);
    this.#emit(run, { ev: "run", patch, counts: this.#counts(run) });
    this.#save(run);
  }

  // ---- starting and steering --------------------------------------------------------------------

  async create({ task, servers, groups, options = {} }) {
    const text = typeof task === "string" ? task.trim() : "";
    if (!text) throw new Error("Describe the task to run.");
    const { byName } = await this.directory.list({ fresh: true });
    const groupNames = (groups ?? []).filter((name) => this.fleet.hasGroup(name));
    const names = this.fleet.resolve({ servers: servers ?? [], groups: groupNames }, new Set(byName.keys()));
    if (names.length === 0) throw new Error("None of the selected servers or groups contain a saved server.");
    await this.mcp.listTools({ refresh: true }); // every server's agent then shares this tool list

    const run = {
      id: `run_${randomBytes(4).toString("hex")}`,
      title: text.length > 80 ? `${text.slice(0, 77)}…` : text,
      task: text,
      groups: groupNames,
      createdAt: Date.now(),
      endedAt: null,
      status: "running",
      pauseReason: null,
      canaryDone: false,
      failuresSeen: 0, // failures already shown to the operator at the last failure pause
      options: {
        concurrency: clamp(options.concurrency, 1, 50, 5),
        canary: options.canary !== false && names.length > 1,
        maxFailures: clamp(options.maxFailures, 0, 100_000, 3),
        allowReboot: options.allowReboot === true,
        allowFlagged: options.allowFlagged === true,
      },
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      targets: names.map((name) => ({ name, status: "pending", summary: "", convId: null, startedAt: null, endedAt: null, attempts: 0, pending: null, nextText: null })),
    };
    this.#runs.set(run.id, run);
    this.#save(run);
    this.#pump(run);
    return run;
  }

  /** Stop starting new servers; the ones in flight finish. */
  pause(id) {
    const run = this.#runs.get(id);
    if (run?.status === "running") this.#patchRun(run, { status: "paused", pauseReason: "Paused by you. Servers already in progress will finish." });
  }

  /** Stop starting new servers and interrupt the ones in flight. */
  stop(id) {
    const run = this.#runs.get(id);
    if (!run || run.status === "done" || run.status === "stopped") return;
    this.#patchRun(run, { status: "stopped", pauseReason: "Stopped by you. Commands already sent to a server may still be running there." });
    for (const target of run.targets) {
      if (IN_FLIGHT.has(target.status)) this.conversations.get(target.convId)?.stop();
    }
  }

  /** Carry on: pending servers start, and ones that were stopped or interrupted pick up again. */
  resume(id) {
    const run = this.#runs.get(id);
    if (!run || run.status === "running") return;
    run.targets.forEach((target, index) => {
      if (target.status === "stopped" || target.status === "interrupted") {
        this.#patchTarget(run, index, {
          status: "pending",
          nextText: `This run was interrupted while you were working on this server. Check where things stand, then finish the task:\n\n${run.task}`,
        });
      }
    });
    run.failuresSeen = (this.#counts(run).failed ?? 0);
    this.#patchRun(run, { status: "running", pauseReason: null, endedAt: null });
    this.#pump(run);
  }

  /**
   * Send servers back for another attempt, in the same conversation so the agent knows what
   * happened last time. `scope` is "unfinished", a status, or a list of server names; `text`
   * is an optional extra instruction from the operator.
   */
  retry(id, { scope = "unfinished", text } = {}) {
    const run = this.#runs.get(id);
    if (!run) return 0;
    const names = Array.isArray(scope) ? new Set(scope) : null;
    const instruction = typeof text === "string" && text.trim() ? text.trim() : null;
    let count = 0;
    run.targets.forEach((target, index) => {
      if (IN_FLIGHT.has(target.status) || target.status === "pending") return;
      const match = names ? names.has(target.name) : scope === "unfinished" ? UNFINISHED.has(target.status) : target.status === scope;
      if (!match) return;
      count++;
      this.#patchTarget(run, index, {
        status: "pending",
        summary: "",
        nextText: instruction
          ? `The operator sent this follow-up for the servers where the task is not finished:\n\n${instruction}\n\nCheck the current state of this server first, then call report_outcome again.`
          : `The operator asked for another attempt at the task on this server. Check its current state first, then finish the task and call report_outcome again:\n\n${run.task}`,
      });
    });
    if (count) {
      run.failuresSeen = (this.#counts(run).failed ?? 0);
      this.#patchRun(run, { status: "running", pauseReason: null, endedAt: null });
      this.#pump(run);
    }
    return count;
  }

  setOptions(id, options) {
    const run = this.#runs.get(id);
    if (!run) return;
    const next = { ...run.options };
    if (options.concurrency !== undefined) next.concurrency = clamp(options.concurrency, 1, 50, next.concurrency);
    if (typeof options.allowReboot === "boolean") next.allowReboot = options.allowReboot;
    if (typeof options.allowFlagged === "boolean") next.allowFlagged = options.allowFlagged;
    this.#patchRun(run, { options: next });
    for (const target of run.targets) {
      const conv = target.convId && this.conversations.get(target.convId);
      if (conv) conv.autoApprove = { reboot: next.allowReboot, flagged: next.allowFlagged };
    }
    this.#pump(run);
  }

  /**
   * Answer approvals that are waiting. `servers` limits it to those servers (default: all that
   * are waiting). With `remember`, later requests of the same kinds in this run are approved
   * without asking; only reboots and guard-flagged commands can be remembered.
   */
  approve(id, { approve, servers, remember = false }) {
    const run = this.#runs.get(id);
    if (!run) return 0;
    const only = Array.isArray(servers) ? new Set(servers) : null;
    const kinds = new Set();
    let count = 0;
    for (const target of run.targets) {
      if (target.status !== "waiting" || (only && !only.has(target.name))) continue;
      const conv = this.conversations.get(target.convId);
      for (const pending of conv?.pendingApprovals() ?? []) {
        kinds.add(pending.kind);
        if (conv.resolveApproval(pending.toolUseId, approve === true)) count++;
      }
    }
    if (approve === true && remember) {
      this.setOptions(id, { ...(kinds.has("reboot") && { allowReboot: true }), ...(kinds.has("flagged") && { allowFlagged: true }) });
    }
    return count;
  }

  async delete(id) {
    const run = this.#runs.get(id);
    if (!run) return false;
    if (run.targets.some((t) => IN_FLIGHT.has(t.status))) throw new Error("Stop the run before deleting it.");
    this.#runs.delete(id);
    clearTimeout(this.#timers.get(id));
    this.#timers.delete(id);
    for (const res of this.#subscribers.get(id) ?? []) res.end();
    this.#subscribers.delete(id);
    this.conversations.forgetRun(id);
    await (this.#writes.get(id) ?? Promise.resolve());
    await fs.rm(path.join(this.dir, id), { recursive: true, force: true });
    return true;
  }

  // ---- scheduling -----------------------------------------------------------------------------

  #pump(run) {
    if (run.status !== "running") return;
    let active = run.targets.filter((t) => IN_FLIGHT.has(t.status)).length;
    // With a canary, one server goes first and the run waits for the operator before the rest.
    const limit = run.options.canary && !run.canaryDone ? 1 : run.options.concurrency;
    for (let index = 0; index < run.targets.length && active < limit; index++) {
      if (run.targets[index].status !== "pending") continue;
      active++;
      this.#work(run, index);
    }
    if (active === 0 && !run.targets.some((t) => t.status === "pending")) {
      this.#patchRun(run, { status: "done", pauseReason: null, endedAt: Date.now() });
    }
  }

  /** Carry out the task on one server and record how it went. */
  async #work(run, index) {
    const target = run.targets[index];
    const first = target.attempts === 0;
    const text =
      target.nextText ??
      `Carry out this task on the server ${target.name}:\n\n${run.task}`;
    this.#patchTarget(run, index, { status: "running", startedAt: Date.now(), endedAt: null, attempts: target.attempts + 1, nextText: null, pending: null, summary: first ? "" : target.summary });

    let status = "failed";
    let summary = "";
    let conv = null;
    try {
      conv = target.convId ? await this.conversations.open(target.convId) : null;
      if (!conv) {
        conv = this.conversations.createForRun(run.id, index, target.name, `${target.name}: ${run.title}`);
        this.#patchTarget(run, index, { convId: conv.id });
      }
      conv.autoApprove = { reboot: run.options.allowReboot, flagged: run.options.allowFlagged };
      conv.outcome = null;
      conv.onPending = () => {
        const pending = conv.pendingApprovals()[0] ?? null;
        if (!IN_FLIGHT.has(target.status)) return;
        this.#patchTarget(run, index, {
          status: pending ? "waiting" : "running",
          pending: pending && { kind: pending.kind, reason: pending.reason, tool: pending.name, input: pending.input },
        });
      };
      const before = { ...conv.usage };
      conv.addItem({ type: "user", text, targets: [target.name] });

      let result = await this.agent.run(conv, { text, targets: [target.name] });
      if (!conv.outcome && !result.stopped && !result.error && run.status !== "stopped") {
        // The agent finished without saying how it went. Ask once.
        const nudge = "You finished without calling report_outcome. Call it now with the outcome of the task on this server.";
        conv.addItem({ type: "user", text: nudge, targets: [target.name] });
        result = await this.agent.run(conv, { text: nudge, targets: [target.name] });
      }

      for (const key of Object.keys(run.usage)) run.usage[key] += conv.usage[key] - before[key];
      if (result.stopped) [status, summary] = ["stopped", "Stopped before it finished."];
      else if (conv.outcome) [status, summary] = [OUTCOME_STATUS[conv.outcome.status] ?? "attention", conv.outcome.summary];
      else if (result.error) [status, summary] = ["failed", result.error];
      else [status, summary] = ["attention", "The agent finished without reporting an outcome. Open the transcript to see what it did."];
    } catch (err) {
      summary = err.message ?? String(err);
    } finally {
      if (conv) {
        conv.onPending = null;
        this.conversations.release(conv); // off to disk unless someone is reading it
      }
    }

    this.#patchTarget(run, index, { status, summary, endedAt: Date.now(), pending: null });
    this.#patchRun(run, { usage: run.usage });
    this.#afterTarget(run, target);
  }

  #afterTarget(run, target) {
    if (run.status === "running") {
      const pendingLeft = run.targets.some((t) => t.status === "pending");
      if (run.options.canary && !run.canaryDone) {
        run.canaryDone = true;
        if (pendingLeft) {
          const went = { succeeded: "succeeded", failed: "failed", attention: "needs attention" }[target.status] ?? target.status;
          this.#patchRun(run, {
            status: "paused",
            pauseReason: `The first server, ${target.name}, ${went}. Look at its result, then resume to run the other ${run.targets.filter((t) => t.status === "pending").length}.`,
          });
          return;
        }
      }
      const failures = this.#counts(run).failed ?? 0;
      if (pendingLeft && run.options.maxFailures > 0 && failures - run.failuresSeen >= run.options.maxFailures) {
        run.failuresSeen = failures;
        this.#patchRun(run, {
          status: "paused",
          pauseReason: `${failures} server${failures === 1 ? " has" : "s have"} failed, so the run paused before starting more. Servers in progress will finish. Resume when you are ready.`,
        });
        return;
      }
    }
    // A paused run whose last servers have now finished has nothing left to resume.
    if (run.status === "paused" && !run.targets.some((t) => t.status === "pending" || IN_FLIGHT.has(t.status))) {
      this.#patchRun(run, { status: "done", pauseReason: null, endedAt: Date.now() });
      return;
    }
    this.#pump(run);
  }
}
