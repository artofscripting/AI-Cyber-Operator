import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { lineDiff } from "../public/diff.js";

/** Largest file edit_file reads, backs up or writes. */
export const MAX_FILE_BYTES = 256 * 1024;
/** Content up to this many base64 characters travels inside the command; larger goes through a temp file. */
const INLINE_B64_MAX = 90_000;
const EXEC_TIMEOUT_MS = 60_000;

/** Single-quote a string for a POSIX shell. */
const q = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
const sha = (text) => (text === null ? null : createHash("sha256").update(text).digest("hex"));

export class ConflictError extends Error {}

/**
 * Reads and writes whole text files on a server through ssh-terminal's ssh_exec, optionally with
 * `sudo -n`. Everything runs inside `sh -c` so it works whatever the login shell is (but not on
 * Windows servers). File contents travel base64-encoded so no byte is mangled on the way.
 */
export class RemoteFiles {
  constructor(mcp) {
    this.mcp = mcp;
  }

  async #sh(connectionId, script) {
    let result;
    try {
      result = await this.mcp.callJson("ssh_exec", { connectionId, command: `sh -c ${q(script)}`, timeoutMs: EXEC_TIMEOUT_MS });
    } catch (err) {
      throw new Error(`The command to access the file did not run: ${err.message}`);
    }
    return { stdout: String(result.stdout ?? ""), stderr: String(result.stderr ?? "").trim(), code: result.code };
  }

  static #prelude(filePath, sudo) {
    const s = sudo ? "sudo -n " : "";
    const check = sudo ? "sudo -n true 2>/dev/null || { echo __SF_NOSUDO; exit 0; }\n" : "";
    return { s, head: `${check}p=${q(filePath)}\n` };
  }

  static #sudoError() {
    return new Error("sudo asks for a password on this server, so the file cannot be accessed with sudo. Tell the operator.");
  }

  /** { exists, content } for a text file. Throws when it is missing access, too large, binary or not a file. */
  async read(connectionId, filePath, { sudo = false } = {}) {
    const { s, head } = RemoteFiles.#prelude(filePath, sudo);
    const script = `${head}if ! ${s}test -e "$p"; then echo __SF_MISSING; exit 0; fi
if ! ${s}test -f "$p"; then echo __SF_NOTFILE; exit 0; fi
n=$(${s}wc -c "$p") || { echo __SF_NOREAD; exit 0; }
set -- $n
echo "__SF_SIZE $1"
[ "$1" -le ${MAX_FILE_BYTES} ] || exit 0
${s}cat "$p" | base64 || echo __SF_NOREAD`;
    const { stdout, stderr } = await this.#sh(connectionId, script);
    const lines = stdout.split(/\r?\n/);
    const marker = lines.findIndex((line) => line.startsWith("__SF_"));
    const tag = marker === -1 ? "" : lines[marker];
    if (tag === "__SF_NOSUDO") throw RemoteFiles.#sudoError();
    if (tag === "__SF_MISSING") return { exists: false, content: null };
    if (tag === "__SF_NOTFILE") throw new Error(`${filePath} exists but is not a regular file.`);
    if (tag === "__SF_NOREAD" || lines.includes("__SF_NOREAD")) {
      throw new Error(`Could not read ${filePath}${stderr ? `: ${stderr}` : ""}.${sudo ? "" : " If it belongs to root, set sudo to true."}`);
    }
    const size = Number(tag.match(/^__SF_SIZE (\d+)$/)?.[1]);
    if (!Number.isInteger(size)) throw new Error(`Could not read ${filePath}${stderr ? `: ${stderr}` : ""}. (Is this a Linux or Unix server?)`);
    if (size > MAX_FILE_BYTES) throw new Error(`${filePath} is ${size} bytes; edit_file handles text files up to ${MAX_FILE_BYTES} bytes.`);
    const bytes = Buffer.from(lines.slice(marker + 1).join(""), "base64");
    if (bytes.length !== size) throw new Error(`Reading ${filePath} came back incomplete (${bytes.length} of ${size} bytes).`);
    if (bytes.includes(0)) throw new Error(`${filePath} looks like a binary file; edit_file only handles text.`);
    return { exists: true, content: bytes.toString("utf8") };
  }

  /** Create or overwrite a file. An existing file keeps its owner and permissions. */
  async write(connectionId, filePath, content, { sudo = false } = {}) {
    const bytes = Buffer.from(content, "utf8");
    if (bytes.length > MAX_FILE_BYTES) throw new Error(`The new content is ${bytes.length} bytes; edit_file handles up to ${MAX_FILE_BYTES}.`);
    const b64 = bytes.toString("base64");
    const { s, head } = RemoteFiles.#prelude(filePath, sudo);
    let fill;
    if (b64.length <= INLINE_B64_MAX) {
      fill = `tmp=$(mktemp) || { echo __SF_FAIL; exit 0; }
printf '%s' '${b64}' | base64 -d > "$tmp" || { unlink "$tmp"; echo __SF_FAIL; exit 0; }`;
    } else {
      // Too long for one command line: upload to a temp file as the SSH user first.
      const tmp = `/tmp/.systemforge-${randomBytes(6).toString("hex")}`;
      const upload = await this.mcp.callTool("sftp_write", { connectionId, path: tmp, content });
      if (upload.isError) throw new Error(`Could not stage the new content: ${upload.text}`);
      fill = `tmp=${q(tmp)}`;
    }
    const script = `${head}${fill}
${s}tee "$p" < "$tmp" > /dev/null
rc=$?
unlink "$tmp"
[ $rc -eq 0 ] && echo __SF_OK || echo __SF_FAIL`;
    const { stdout, stderr } = await this.#sh(connectionId, script);
    if (stdout.includes("__SF_NOSUDO")) throw RemoteFiles.#sudoError();
    if (!stdout.includes("__SF_OK")) {
      throw new Error(`Could not write ${filePath}${stderr ? `: ${stderr}` : ""}.${sudo ? "" : " If it belongs to root, set sudo to true."}`);
    }
  }

  async remove(connectionId, filePath, { sudo = false } = {}) {
    const { s, head } = RemoteFiles.#prelude(filePath, sudo);
    const { stdout, stderr } = await this.#sh(connectionId, `${head}${s}unlink "$p" && echo __SF_OK || echo __SF_FAIL`);
    if (stdout.includes("__SF_NOSUDO")) throw RemoteFiles.#sudoError();
    if (!stdout.includes("__SF_OK")) throw new Error(`Could not remove ${filePath}${stderr ? `: ${stderr}` : ""}.`);
  }
}

/**
 * Apply exact text replacements. Each old_text must occur exactly once. A file with Windows line
 * endings also matches replacements written with plain newlines.
 */
export function applyEdits(text, edits) {
  let out = text;
  edits.forEach((edit, i) => {
    let { old_text: from, new_text: to } = edit;
    let count = out.split(from).length - 1;
    if (count === 0 && out.includes("\r\n") && !from.includes("\r\n")) {
      from = from.replace(/\n/g, "\r\n");
      to = to.replace(/\r?\n/g, "\r\n");
      count = out.split(from).length - 1;
    }
    if (count === 0) throw new Error(`Edit ${i + 1}: old_text was not found in the file. Read the file again and copy the text exactly, including whitespace.`);
    if (count > 1) throw new Error(`Edit ${i + 1}: old_text appears ${count} times. Include more of the surrounding lines so it matches exactly once.`);
    out = out.replace(from, () => to);
  });
  return out;
}

/**
 * Every file change Claude makes through edit_file (and sftp_write / sftp_remove): the content
 * before and after, so the operator can see a diff and undo it. One JSON file per change under
 * data/changes/; only the small summary is kept in memory.
 */
export class FileChanges {
  #meta = new Map(); // id -> summary (no file contents)
  #writes = new Map();

  constructor({ dir, mcp }) {
    this.dir = dir;
    this.mcp = mcp;
    this.files = new RemoteFiles(mcp);
  }

  async load() {
    await fs.mkdir(this.dir, { recursive: true });
    for (const name of await fs.readdir(this.dir)) {
      if (!name.endsWith(".json")) continue;
      try {
        const record = JSON.parse(await fs.readFile(path.join(this.dir, name), "utf8"));
        // A change that was about to be applied when the app stopped may or may not have happened.
        if (record.status === "proposed" || record.status === "applying") record.status = "unknown";
        this.#meta.set(record.id, FileChanges.summary(record));
      } catch {
        // skip unreadable files
      }
    }
    return this.#meta.size;
  }

  static summary(record) {
    const { id, convId, toolUseId, tool, server, path: filePath, sudo, created, deleted, status, added, removed, createdAt, appliedAt, undoneAt, error, canUndo } = record;
    return { id, convId, toolUseId, tool, server, path: filePath, sudo, created, deleted, status, added, removed, createdAt, appliedAt, undoneAt, error, canUndo };
  }

  #file(id) {
    if (!/^chg_[a-f0-9]+$/.test(id)) throw new Error("Bad change id.");
    return path.join(this.dir, `${id}.json`);
  }

  async #save(record) {
    this.#meta.set(record.id, FileChanges.summary(record));
    const file = this.#file(record.id);
    const data = JSON.stringify(record);
    const next = (this.#writes.get(record.id) ?? Promise.resolve()).then(async () => {
      await fs.mkdir(this.dir, { recursive: true });
      await fs.writeFile(`${file}.tmp`, data);
      await fs.rename(`${file}.tmp`, file);
    });
    this.#writes.set(record.id, next.catch(() => {}));
    await next;
  }

  /** The full record, contents included. */
  async get(id) {
    if (!this.#meta.has(id)) return null;
    await this.#writes.get(id);
    const record = JSON.parse(await fs.readFile(this.#file(id), "utf8"));
    if (record.status === "proposed" || record.status === "applying") record.status = this.#meta.get(id).status;
    return record;
  }

  meta(id) {
    return this.#meta.get(id) ?? null;
  }

  /** The saved profile a connection belongs to, if any (undo reconnects by profile). */
  async #profileOf(connectionId) {
    try {
      const { connections = [] } = await this.mcp.callJson("ssh_list_connections");
      return connections.find((c) => c.id === connectionId)?.profile ?? null;
    } catch {
      return null;
    }
  }

  /**
   * Read the file as it is now and work out the change. Nothing on the server changes yet.
   * `change` is { content } (whole file), { edits } (replacements) or { remove: true }.
   * Throws with a message meant for Claude when the change cannot be prepared.
   */
  async prepare({ convId, toolUseId, tool, connectionId, path: filePath, sudo = false, change }) {
    if (typeof filePath !== "string" || !filePath.startsWith("/")) throw new Error("path must be an absolute path on the server, starting with /.");
    const current = await this.files.read(connectionId, filePath, { sudo });
    let after;
    if (change.remove) {
      if (!current.exists) throw new Error(`${filePath} does not exist.`);
      after = null;
    } else if (change.edits) {
      if (!current.exists) throw new Error(`${filePath} does not exist, so there is nothing to edit. To create it, give the whole file as content.`);
      after = applyEdits(current.content, change.edits);
    } else {
      after = change.content;
    }
    if (after !== null && current.exists && after === current.content) throw new Error(`${filePath} already has exactly this content; nothing to change.`);
    const diff = lineDiff(current.content, after);
    const server = await this.#profileOf(connectionId);
    const record = {
      id: `chg_${randomBytes(6).toString("hex")}`,
      convId,
      toolUseId,
      tool,
      server,
      connectionId,
      path: filePath,
      sudo: Boolean(sudo),
      before: current.content,
      after,
      created: !current.exists,
      deleted: after === null,
      added: diff.added,
      removed: diff.removed,
      status: "proposed",
      canUndo: Boolean(server),
      createdAt: Date.now(),
    };
    await this.#save(record);
    return { record, diff };
  }

  /** Write the prepared change to the server (edit_file). */
  async apply(record) {
    record.status = "applying";
    await this.#save(record);
    try {
      if (record.after === null) await this.files.remove(record.connectionId, record.path, { sudo: record.sudo });
      else await this.files.write(record.connectionId, record.path, record.after, { sudo: record.sudo });
    } catch (err) {
      await this.finish(record, { status: "failed", error: err.message });
      throw err;
    }
    await this.finish(record, { status: "applied" });
  }

  /** Record how a prepared change ended: applied, failed or declined. */
  async finish(record, { status, error }) {
    Object.assign(record, { status, error: error ?? undefined });
    if (status === "applied") record.appliedAt = Date.now();
    await this.#save(record);
  }

  /**
   * Put the file back as it was before the change. Refuses (ConflictError) if the file has
   * changed since, unless `force`.
   */
  async undo(id, { force = false } = {}) {
    const record = await this.get(id);
    if (!record) throw new Error("No such change.");
    if (record.status !== "applied") throw new Error(record.status === "undone" ? "This change was already undone." : "Only a change that was applied can be undone.");
    if (!record.server) throw new Error("This change was made over a connection that is not a saved server, so the console cannot reconnect to undo it.");
    const connected = await this.mcp.callTool("ssh_connect", { profile: record.server, readyTimeoutMs: 20_000 });
    if (connected.isError) throw new Error(`Could not connect to ${record.server}: ${connected.text}`);
    const connectionId = JSON.parse(connected.text).connection.id;
    const now = await this.files.read(connectionId, record.path, { sudo: record.sudo });
    const expected = record.after;
    const unchanged = expected === null ? !now.exists : now.exists && sha(now.content) === sha(expected);
    if (!unchanged && !force) {
      throw new ConflictError(`${record.path} on ${record.server} has changed since Claude wrote it. Undoing now would also throw away those later changes.`);
    }
    if (record.before === null) {
      if (now.exists) await this.files.remove(connectionId, record.path, { sudo: record.sudo });
    } else {
      await this.files.write(connectionId, record.path, record.before, { sudo: record.sudo });
    }
    record.status = "undone";
    record.undoneAt = Date.now();
    await this.#save(record);
    return FileChanges.summary(record);
  }
}
