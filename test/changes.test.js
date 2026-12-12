import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { FileChanges, ConflictError } from "../src/changes.js";

// The file helpers are shell scripts meant for a server. Here they run in a local `sh` against a
// temp folder, standing in for ssh_exec. Skipped where no POSIX shell is available.
const shell = spawnSync("sh", ["-c", "command -v base64 mktemp tee unlink >/dev/null && echo ok"], { encoding: "utf8" });
const haveShell = !shell.error && shell.stdout.trim() === "ok";

/** A path as the local sh sees it (Git Bash on Windows uses /c/Users/...). */
const posix = (p) => p.replace(/^([A-Za-z]):[\\/]/, (_, drive) => `/${drive.toLowerCase()}/`).replace(/\\/g, "/");

function localMcp() {
  return {
    async callJson(name, args) {
      if (name === "ssh_exec") {
        const r = spawnSync("sh", ["-c", args.command], { encoding: "utf8" });
        return { stdout: r.stdout, stderr: r.stderr, code: r.status };
      }
      if (name === "ssh_list_connections") return { connections: [{ id: "conn_1", profile: "web-01" }] };
      throw new Error(`unexpected ${name}`);
    },
    async callTool(name) {
      if (name === "ssh_connect") return { isError: false, text: JSON.stringify({ connection: { id: "conn_2" } }) };
      throw new Error(`unexpected ${name}`);
    },
  };
}

test("edit, undo, refuse an undo over later changes, and undo a new file", { skip: !haveShell && "no POSIX shell here" }, async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "sf-changes-"));
  try {
    const changes = new FileChanges({ dir: path.join(dir, "records"), mcp: localMcp() });
    await changes.load();
    const file = path.join(dir, "app.conf");
    const remote = posix(file);
    await fs.writeFile(file, "listen 80;\nroot /srv/www;\n");

    // Edit part of the file, then undo it.
    const { record, diff } = await changes.prepare({ convId: "c1", toolUseId: "t1", tool: "edit_file", connectionId: "conn_1", path: remote, change: { edits: [{ old_text: "listen 80;", new_text: "listen 8080;" }] } });
    assert.equal(record.server, "web-01");
    assert.equal(record.status, "proposed");
    assert.deepEqual([diff.added, diff.removed], [1, 1]);
    assert.equal(await fs.readFile(file, "utf8"), "listen 80;\nroot /srv/www;\n", "preparing changes nothing");
    await changes.apply(record);
    assert.equal(await fs.readFile(file, "utf8"), "listen 8080;\nroot /srv/www;\n");
    assert.equal(changes.meta(record.id).status, "applied");
    await changes.undo(record.id);
    assert.equal(await fs.readFile(file, "utf8"), "listen 80;\nroot /srv/www;\n");
    assert.equal(changes.meta(record.id).status, "undone");
    await assert.rejects(changes.undo(record.id), /already undone/);

    // A file changed again after Claude's edit is not silently overwritten.
    const second = await changes.prepare({ convId: "c1", toolUseId: "t2", tool: "edit_file", connectionId: "conn_1", path: remote, change: { content: "listen 81;\n" } });
    await changes.apply(second.record);
    await fs.writeFile(file, "listen 82;\n");
    await assert.rejects(changes.undo(second.record.id), ConflictError);
    await changes.undo(second.record.id, { force: true });
    assert.equal(await fs.readFile(file, "utf8"), "listen 80;\nroot /srv/www;\n");

    // A new file is removed again by undo.
    const created = path.join(dir, "new.txt");
    const third = await changes.prepare({ convId: "c1", toolUseId: "t3", tool: "edit_file", connectionId: "conn_1", path: posix(created), change: { content: "hello\n" } });
    assert.equal(third.record.created, true);
    await changes.apply(third.record);
    assert.equal(await fs.readFile(created, "utf8"), "hello\n");
    await changes.undo(third.record.id);
    await assert.rejects(fs.access(created));

    // Problems come back as messages for Claude.
    await assert.rejects(changes.prepare({ convId: "c1", toolUseId: "t4", tool: "edit_file", connectionId: "conn_1", path: posix(path.join(dir, "missing.conf")), change: { edits: [{ old_text: "a", new_text: "b" }] } }), /does not exist/);
    await assert.rejects(changes.prepare({ convId: "c1", toolUseId: "t5", tool: "edit_file", connectionId: "conn_1", path: "relative/path", change: { content: "x" } }), /absolute path/);

    // Records survive a restart.
    const reloaded = new FileChanges({ dir: path.join(dir, "records"), mcp: localMcp() });
    await reloaded.load();
    assert.equal(reloaded.meta(record.id).status, "undone");
    assert.equal((await reloaded.get(third.record.id)).after, "hello\n");
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
