import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Agent } from "../src/agent.js";
import { Conversation } from "../src/conversations.js";
import { NotesStore } from "../src/notes.js";

/** Stands in for the Anthropic client: replays scripted responses and records each request. */
function scriptedClaude(script, requests) {
  return {
    beta: {
      messages: {
        stream(body) {
          requests.push(structuredClone(body));
          const message = script.shift();
          if (!message) throw new Error("The script ran out of responses.");
          const events = [];
          message.content.forEach((block, index) => {
            if (block.type === "tool_use") events.push({ type: "content_block_start", index, content_block: { ...block, input: {} } });
            else if (block.type === "text") {
              events.push({ type: "content_block_start", index, content_block: { type: "text", text: "" } });
              events.push({ type: "content_block_delta", index, delta: { type: "text_delta", text: block.text } });
            } else events.push({ type: "content_block_start", index, content_block: block });
          });
          return {
            async *[Symbol.asyncIterator]() {
              yield* events;
            },
            finalMessage: async () => ({ usage: { input_tokens: 10, output_tokens: 5 }, ...message }),
          };
        },
      },
    },
  };
}

const tool = (id, name, input) => ({ type: "tool_use", id, name, input });
const step = (...content) => ({ content, stop_reason: content.some((b) => b.type === "tool_use") ? "tool_use" : "end_turn" });

function fakeMcp(executed) {
  const tools = [
    { name: "ssh_exec", inputSchema: { type: "object", properties: { connectionId: { type: "string" }, command: { type: "string" } }, required: ["connectionId", "command"] }, annotations: { readOnlyHint: false } },
    { name: "ssh_list_connections", inputSchema: { type: "object", properties: {} }, annotations: { readOnlyHint: true } },
  ];
  return {
    listTools: async () => tools,
    async callTool(name, args) {
      executed.push(args.command ?? name);
      return { text: JSON.stringify({ stdout: "ok\n", stderr: "", code: 0 }), isError: false };
    },
    callJson: async () => ({ connections: [] }),
  };
}

async function setup(script) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "sf-agent-"));
  const notes = new NotesStore(dir);
  await notes.load();
  notes.add("web-01", "Debian 12; nginx serves /srv/www");
  const host = { name: "web-01", username: "admin", host: "10.0.0.5" };
  const executed = [];
  const requests = [];
  const agent = new Agent({
    mcp: fakeMcp(executed),
    config: { model: "claude-opus-5-5", effort: "high", toolResultMaxChars: 60_000, clearToolResultsAt: 80_000, compactAt: 200_000 },
    directory: { list: async () => ({ hosts: [host], byName: new Map([[host.name, host]]) }) },
    fleet: { membership: () => new Map(), groups: () => [] },
    notes,
  });
  Object.defineProperty(agent, "anthropic", { value: scriptedClaude(script, requests) });
  const cleanup = async () => {
    await notes.flush();
    await fs.rm(dir, { recursive: true, force: true });
  };
  return { agent, notes, executed, requests, cleanup };
}

const resultFor = (conv, id) => conv.messages.flatMap((m) => (Array.isArray(m.content) ? m.content : [])).find((b) => b.type === "tool_result" && b.tool_use_id === id);

test("plan first: looks around, holds changes until the plan is approved, then carries on", async () => {
  const script = [
    step({ type: "text", text: "Looking first." }, tool("t1", "ssh_exec", { connectionId: "c1", command: "cat /etc/os-release" })),
    step(tool("t2", "ssh_exec", { connectionId: "c1", command: "apt-get install -y nginx" })),
    step(tool("t3", "propose_plan", { summary: "Install nginx.", steps: [{ action: "apt-get install -y nginx", risk: "low" }] })),
    step(tool("t4", "ssh_exec", { connectionId: "c1", command: "apt-get install -y nginx" })),
    step({ type: "text", text: "Done." }),
    step({ type: "text", text: "You're welcome." }),
  ];
  const { agent, executed, requests, cleanup } = await setup(script);
  try {
    const conv = new Conversation("plan");
    conv.planMode = true;
    const asked = [];
    conv.onPending = () => {
      for (const pending of conv.pendingApprovals()) {
        asked.push(`${pending.name}:${pending.kind}`);
        if (pending.name === "propose_plan") conv.resolveApproval(pending.toolUseId, true, "use the distro package");
        else conv.resolveApproval(pending.toolUseId, false);
      }
    };

    const result = await agent.run(conv, { text: "install nginx", targets: ["web-01"], groups: [] });
    assert.deepEqual(result, { stopped: false, error: null });
    assert.deepEqual(executed, ["cat /etc/os-release", "apt-get install -y nginx"], "the change before approval did not run; the one after did");
    assert.deepEqual(asked, ["ssh_exec:plan", "propose_plan:plan"]);
    assert.match(resultFor(conv, "t2").content, /declined/);
    assert.match(resultFor(conv, "t3").content, /approved this plan\. Their note: "use the distro package"/);
    assert.equal(conv.items.find((it) => it.id === "t3").plan.approved, true);

    // What Claude was sent.
    const first = requests[0];
    const context = first.messages[0].content[0].text;
    assert.match(context, /<server_notes server="web-01"/);
    assert.match(context, /Debian 12/);
    assert.match(context, /Plan first is ON/);
    assert.ok(first.betas.includes("context-management-2025-06-27") && first.betas.includes("compact-2026-01-12"));
    assert.deepEqual(first.context_management.edits.map((e) => e.type), ["clear_tool_uses_20250919", "compact_20260112"]);
    const names = first.tools.map((t) => t.name);
    assert.ok(["edit_file", "server_notes", "propose_plan"].every((n) => names.includes(n)));
    assert.ok(!names.includes("report_outcome"));

    // Notes already shown are not repeated while they are unchanged.
    await agent.run(conv, { text: "thanks", targets: ["web-01"], groups: [] });
    const later = conv.messages.filter((m) => m.role === "user" && typeof m.content[0]?.text === "string").at(-1).content[0].text;
    assert.doesNotMatch(later, /<server_notes/);
    assert.match(later, /Notes for web-01: unchanged/);
  } finally {
    await cleanup();
  }
});

test("server_notes, compaction and usage", async () => {
  const script = [
    step(tool("n1", "server_notes", { server: "web-01", action: "add", text: "certbot renews via systemd timer" })),
    step(tool("n2", "server_notes", { server: "nope", action: "read" })),
    {
      content: [{ type: "compaction", content: "<summary>Earlier work on web-01.</summary>" }, { type: "text", text: "Carrying on." }],
      stop_reason: "end_turn",
      usage: {
        input_tokens: 50,
        output_tokens: 5,
        iterations: [
          { type: "compaction", input_tokens: 1000, output_tokens: 100 },
          { type: "message", input_tokens: 50, cache_read_input_tokens: 10, output_tokens: 5 },
        ],
      },
    },
    step({ type: "text", text: "Next." }),
  ];
  const { agent, notes, requests, cleanup } = await setup(script);
  try {
    const conv = new Conversation("notes");
    await agent.run(conv, { text: "check certs", targets: ["web-01"], groups: [] });
    assert.match(notes.get("web-01").text, /- certbot renews via systemd timer$/);
    assert.match(resultFor(conv, "n2").content, /no saved server named "nope"/);
    assert.ok(conv.items.some((it) => it.type === "notice" && /summarized the earlier part/.test(it.text)));
    assert.equal(conv.usage.input, 10 + 10 + 50 + 1000, "summarizing is counted");
    assert.equal(conv.context, 60);

    await agent.run(conv, { text: "and now?", targets: ["web-01"], groups: [] });
    const last = requests.at(-1);
    assert.equal(last.messages[0].role, "assistant", "nothing before the summary is sent");
    assert.equal(last.messages[0].content[0].type, "compaction");
    assert.match(last.messages.at(-1).content[0].text, /<server_notes server="web-01"/, "notes are shown again after a summary");
  } finally {
    await cleanup();
  }
});
