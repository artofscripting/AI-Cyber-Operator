import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { RunManager } from "../src/runs.js";

test("runs a large group with a canary and bounded concurrency", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "csm-run-test-"));
  const names = Array.from({ length: 1000 }, (_, index) => `server-${index}`);
  const byName = new Map(names.map((name) => [name, { name }]));
  let active = 0;
  let peak = 0;
  const conversations = {
    createForRun(runId, index) {
      return { id: `${runId}-${index}`, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, addItem() {} };
    },
    release() {},
    forgetRun() {},
  };
  const manager = new RunManager({
    dir,
    conversations,
    directory: { list: async () => ({ byName }) },
    fleet: { hasGroup: (name) => name === "fleet", resolve: () => names },
    mcp: { listTools: async () => [] },
    agent: { async run(conversation) { active++; peak = Math.max(peak, active); await new Promise((resolve) => setImmediate(resolve)); active--; conversation.outcome = { status: "succeeded", summary: "Verified" }; return {}; } },
  });
  try {
    const run = await manager.create({ task: "Inspect", groups: ["fleet"], options: { concurrency: 8, canary: true } });
    while (run.status === "running" && !run.canaryDone) await new Promise((resolve) => setImmediate(resolve));
    assert.equal(run.status, "paused");
    assert.equal(run.targets.filter((target) => target.status === "succeeded").length, 1);
    manager.resume(run.id);
    while (run.status === "running") await new Promise((resolve) => setImmediate(resolve));
    assert.equal(run.status, "done");
    assert.equal(run.targets.filter((target) => target.status === "succeeded").length, 1000);
    assert.ok(peak <= 8);
    await manager.delete(run.id);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});