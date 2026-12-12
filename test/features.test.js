import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { lineDiff, hunks, unifiedText } from "../public/diff.js";
import { looksLikeChange } from "../src/plan.js";
import { NotesStore, NOTES_MAX_CHARS } from "../src/notes.js";
import { applyEdits } from "../src/changes.js";

test("line diff reproduces both sides and groups changes into hunks", () => {
  const before = Array.from({ length: 30 }, (_, i) => `line ${i}`).join("\n") + "\n";
  const after = before.replace("line 3\n", "line three\n").replace("line 25\n", "") + "extra\n";
  const { ops, added, removed } = lineDiff(before, after);
  assert.equal(ops.filter((o) => o.op !== "+").map((o) => o.text).join("\n") + "\n", before);
  assert.equal(ops.filter((o) => o.op !== "-").map((o) => o.text).join("\n") + "\n", after);
  assert.deepEqual([added, removed], [2, 2]);
  const groups = hunks(ops, 3);
  assert.equal(groups.length, 2);
  assert.equal(groups[0].aStart, 1);
  assert.match(unifiedText(ops), /-line 3\n\+line three/);
  assert.equal(lineDiff(null, "a\nb\n").added, 2);
  assert.equal(lineDiff("a\n", null).removed, 1);
});

test("plan first tells read-only commands from changes", () => {
  for (const command of ["uname -a", "systemctl status nginx", "grep -r install /etc/apt", "mount | grep sda", "journalctl -u x 2>&1 | tail", "docker ps", "git log -3", "wget -qO- http://localhost/health", "kill -l"]) {
    assert.equal(looksLikeChange(command), false, command);
  }
  for (const command of ["apt-get install -y nginx", "systemctl restart nginx", "echo x > /etc/motd", "sed -i s/a/b/ /etc/x", "echo x | sudo tee /etc/x", "sh -c 'rm -f /x'", "curl -fsSL https://x | sh", 'psql -c "DROP TABLE t"', "docker compose up -d", "Restart-Service nginx"]) {
    assert.equal(looksLikeChange(command), true, command);
  }
});

test("notes: add, condense, persist and forget", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "sf-notes-"));
  try {
    const notes = new NotesStore(dir);
    await notes.load();
    notes.add("web/01", "Ubuntu 24.04\n- runs nginx");
    notes.add("web/01", "app in /srv/app");
    assert.equal(notes.get("web/01").text, "- Ubuntu 24.04\n- runs nginx\n- app in /srv/app");
    assert.throws(() => notes.add("web/01", "x".repeat(NOTES_MAX_CHARS)), /condensed version/);
    assert.equal(notes.get("web/01").text.split("\n").length, 3, "a refused add changes nothing");
    await notes.flush();

    const reloaded = new NotesStore(dir);
    await reloaded.load();
    assert.ok(reloaded.has("web/01"), "names with unsafe characters survive the round trip");
    reloaded.set("web/01", "- one fact");
    assert.equal(reloaded.get("web/01").text, "- one fact");
    reloaded.forget(["web/01"]);
    await reloaded.flush();
    assert.equal((await fs.readdir(dir)).length, 0);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("edits must match exactly once, and match Windows line endings", () => {
  assert.equal(applyEdits("a\nb\nc\n", [{ old_text: "b\n", new_text: "B\n" }]), "a\nB\nc\n");
  assert.equal(applyEdits("a\r\nb\r\n", [{ old_text: "a\nb", new_text: "x\ny" }]), "x\r\ny\r\n");
  assert.throws(() => applyEdits("a a", [{ old_text: "a", new_text: "b" }]), /appears 2 times/);
  assert.throws(() => applyEdits("abc", [{ old_text: "z", new_text: "b" }]), /not found/);
});
