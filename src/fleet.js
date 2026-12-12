import fs from "node:fs/promises";
import path from "node:path";

/**
 * What this app knows about servers beyond their ssh-terminal profile: which groups they belong
 * to, and how their last connection test went. ssh-terminal has no notion of groups, so they are
 * kept here, in one JSON file. A server can be in any number of groups.
 */
export class Fleet {
  #groups = new Map(); // name -> { description, members: Set<server name> }
  #tests = new Map(); // server name -> { ok, at, info?, error?, hostKey? }
  #tags = new Map();
  #testing = new Set(); // servers with a test in flight
  #write = Promise.resolve();
  #timer = null;

  constructor(file) {
    this.file = file;
    this.version = 0; // bumped on every change, so callers can tell when to refresh
  }

  async load() {
    try {
      const data = JSON.parse(await fs.readFile(this.file, "utf8"));
      for (const g of data.groups ?? []) this.#groups.set(g.name, { description: g.description ?? "", members: new Set(g.members ?? []) });
      for (const [name, test] of Object.entries(data.tests ?? {})) this.#tests.set(name, test);
      for (const [name, tags] of Object.entries(data.tags ?? {})) if (Array.isArray(tags)) this.#tags.set(name, new Set(tags));
    } catch (err) {
      if (err.code !== "ENOENT") console.warn(`Could not read ${this.file}: ${err.message}`);
    }
  }

  #changed() {
    this.version++;
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => {
      const data = JSON.stringify({
        groups: [...this.#groups].map(([name, g]) => ({ name, description: g.description, members: [...g.members] })),
        tests: Object.fromEntries(this.#tests),
        tags: Object.fromEntries([...this.#tags].map(([name, tags]) => [name, [...tags]])),
      });
      this.#write = this.#write
        .then(async () => {
          await fs.mkdir(path.dirname(this.file), { recursive: true });
          await fs.writeFile(`${this.file}.tmp`, data);
          await fs.rename(`${this.file}.tmp`, this.file);
        })
        .catch((err) => console.warn(`Could not save ${this.file}: ${err.message}`));
    }, 300);
  }

  // ---- groups ---------------------------------------------------------------------------------

  /** Groups with their member counts, counting only servers that still exist. */
  groups(existing) {
    return [...this.#groups]
      .map(([name, g]) => ({ name, description: g.description, count: [...g.members].filter((m) => existing.has(m)).length }))
      .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
  }

  hasGroup(name) {
    return this.#groups.has(name);
  }

  /** server name -> sorted group names */
  membership() {
    const map = new Map();
    for (const [name, g] of this.#groups) {
      for (const member of g.members) {
        if (!map.has(member)) map.set(member, []);
        map.get(member).push(name);
      }
    }
    for (const list of map.values()) list.sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    return map;
  }

  createGroup(name, description = "", members = []) {
    if (this.#groups.has(name)) throw new Error(`A group named "${name}" already exists.`);
    this.#groups.set(name, { description, members: new Set(members) });
    this.#changed();
  }

  updateGroup(name, { rename, description }) {
    const group = this.#groups.get(name);
    if (!group) throw new Error(`No group named "${name}".`);
    if (description !== undefined) group.description = description;
    if (rename && rename !== name) {
      if (this.#groups.has(rename)) throw new Error(`A group named "${rename}" already exists.`);
      this.#groups.delete(name);
      this.#groups.set(rename, group);
    }
    this.#changed();
  }

  deleteGroup(name) {
    if (this.#groups.delete(name)) this.#changed();
  }

  /** Add servers to a group, creating it if needed. */
  addMembers(name, servers) {
    let group = this.#groups.get(name);
    if (!group) this.#groups.set(name, (group = { description: "", members: new Set() }));
    for (const server of servers) group.members.add(server);
    this.#changed();
  }

  removeMembers(name, servers) {
    const group = this.#groups.get(name);
    if (!group) return;
    for (const server of servers) group.members.delete(server);
    this.#changed();
  }

  /** Server names for a mix of individual servers and groups: existing ones only, no repeats. */
  resolve({ servers = [], groups = [] }, existing) {
    const out = new Set();
    for (const name of servers) if (existing.has(name)) out.add(name);
    for (const groupName of groups) {
      for (const member of this.#groups.get(groupName)?.members ?? []) if (existing.has(member)) out.add(member);
    }
    return [...out].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  }

  tags(name) {
    return [...(this.#tags.get(name) ?? [])].sort((left, right) => left.localeCompare(right, undefined, { numeric: true }));
  }

  updateTags(servers, { add = [], remove = [] }) {
    for (const name of servers) {
      const tags = new Set(this.#tags.get(name) ?? []);
      for (const tag of add) tags.add(tag);
      for (const tag of remove) tags.delete(tag);
      if (tags.size) this.#tags.set(name, tags);
      else this.#tags.delete(name);
    }
    this.#changed();
  }

  /** A server profile was removed: drop it from every group and forget its test result. */
  forgetServers(names) {
    for (const group of this.#groups.values()) for (const name of names) group.members.delete(name);
    for (const name of names) { this.#tests.delete(name); this.#tags.delete(name); }
    this.#changed();
  }

  // ---- connection tests -------------------------------------------------------------------------

  test(name) {
    return this.#testing.has(name) ? { ...(this.#tests.get(name) ?? {}), busy: true } : (this.#tests.get(name) ?? null);
  }

  setTesting(name, on) {
    if (on) this.#testing.add(name);
    else this.#testing.delete(name);
    this.version++;
  }

  setTest(name, result) {
    this.#tests.set(name, { ...result, at: Date.now() });
    this.#changed();
  }

  get testsRunning() {
    return this.#testing.size;
  }
}
