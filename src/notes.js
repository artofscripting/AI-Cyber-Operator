import fs from "node:fs/promises";
import path from "node:path";

/** Longest notes one server may have. Claude is told to condense when it reaches this. */
export const NOTES_MAX_CHARS = 6000;

/** A server name as a safe file name: letters, digits, dot, dash and underscore stay; the rest is hex-escaped. */
const fileName = (name) => `${name.replace(/[^A-Za-z0-9._-]/g, (c) => `~${c.codePointAt(0).toString(16)}~`)}.md`;
const serverName = (file) => file.slice(0, -3).replace(/~([0-9a-f]+)~/g, (_, hex) => String.fromCodePoint(Number.parseInt(hex, 16)));

/**
 * What the console has learned about each server, kept between chats: one Markdown file per
 * server under data/notes/. Claude adds to them as it works; the operator can edit them in the
 * server dialog. They are loaded into Claude's context whenever the server is a target.
 */
export class NotesStore {
  #notes = new Map(); // server name -> { text, updatedAt }
  #writes = new Map(); // server name -> promise of its last write

  constructor(dir) {
    this.dir = dir;
  }

  async load() {
    await fs.mkdir(this.dir, { recursive: true });
    for (const file of await fs.readdir(this.dir)) {
      if (!file.endsWith(".md")) continue;
      try {
        const full = path.join(this.dir, file);
        const [text, stat] = await Promise.all([fs.readFile(full, "utf8"), fs.stat(full)]);
        if (text.trim()) this.#notes.set(serverName(file), { text: text.trim(), updatedAt: stat.mtimeMs });
      } catch (err) {
        console.warn(`Skipping unreadable notes file ${file}: ${err.message}`);
      }
    }
    return this.#notes.size;
  }

  has(name) {
    return this.#notes.has(name);
  }

  /** { text, updatedAt }, with empty text when there are no notes. */
  get(name) {
    return this.#notes.get(name) ?? { text: "", updatedAt: 0 };
  }

  /** Replace a server's notes. Empty text deletes them. Throws if they are too long. */
  set(name, text) {
    const clean = String(text ?? "").replace(/\r\n?/g, "\n").trim();
    if (clean.length > NOTES_MAX_CHARS) {
      throw new Error(`Notes are limited to ${NOTES_MAX_CHARS} characters; these are ${clean.length}. Condense them.`);
    }
    if (clean) this.#notes.set(name, { text: clean, updatedAt: Date.now() });
    else this.#notes.delete(name);
    this.#persist(name, clean);
    return this.get(name);
  }

  /** Add lines to a server's notes, as bullets. Throws (and changes nothing) if the result is too long. */
  add(name, lines) {
    const bullets = String(lines ?? "")
      .replace(/\r\n?/g, "\n")
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => (/^[-*]\s/.test(line) ? line : `- ${line}`));
    if (!bullets.length) throw new Error("Nothing to add.");
    const current = this.get(name).text;
    const next = current ? `${current}\n${bullets.join("\n")}` : bullets.join("\n");
    if (next.length > NOTES_MAX_CHARS) {
      throw new Error(
        `Adding this would take ${name}'s notes to ${next.length} characters, over the ${NOTES_MAX_CHARS} limit. Read them, then use replace to write a condensed version that keeps what still matters.`,
      );
    }
    return this.set(name, next);
  }

  /** Servers were removed: their notes go too. */
  forget(names) {
    for (const name of names) {
      if (!this.#notes.has(name)) continue;
      this.#notes.delete(name);
      this.#persist(name, "");
    }
  }

  #persist(name, text) {
    const file = path.join(this.dir, fileName(name));
    const previous = this.#writes.get(name) ?? Promise.resolve();
    const next = previous
      .then(async () => {
        if (!text) return fs.rm(file, { force: true });
        await fs.mkdir(this.dir, { recursive: true });
        await fs.writeFile(`${file}.tmp`, `${text}\n`);
        await fs.rename(`${file}.tmp`, file);
      })
      .catch((err) => console.warn(`Could not save notes for ${name}: ${err.message}`))
      .finally(() => {
        if (this.#writes.get(name) === next) this.#writes.delete(name);
      });
    this.#writes.set(name, next);
  }

  /** Wait for pending writes (tests and shutdown). */
  async flush() {
    await Promise.all(this.#writes.values());
  }
}
