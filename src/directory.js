/**
 * The saved server profiles, as ssh-terminal reports them. Listing thousands of profiles is not
 * free, and many parts of the app want the list at once (the UI, every agent turn, every server
 * in a run), so the result is shared for a few seconds and concurrent callers share one request.
 */
const TTL_MS = 5_000;

export class HostDirectory {
  #cache = null;
  #at = 0;
  #pending = null;

  constructor(mcp) {
    this.mcp = mcp;
  }

  /** Resolves to { hosts, hostsFile, byName }. */
  async list({ fresh = false } = {}) {
    if (!fresh && this.#cache && Date.now() - this.#at < TTL_MS) return this.#cache;
    this.#pending ??= this.mcp
      .callJson("ssh_list_hosts")
      .then((data) => {
        const hosts = data.hosts ?? [];
        this.#cache = { hosts, hostsFile: data.hostsFile, byName: new Map(hosts.map((h) => [h.name, h])) };
        this.#at = Date.now();
        return this.#cache;
      })
      .finally(() => {
        this.#pending = null;
      });
    return this.#pending;
  }

  async find(name, opts) {
    return (await this.list(opts)).byName.get(name) ?? null;
  }

  /** Call after anything that adds, changes or removes a profile. */
  invalidate() {
    this.#at = 0;
  }
}
