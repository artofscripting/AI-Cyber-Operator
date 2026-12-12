import express from "express";
import { createHash } from "node:crypto";
import { McpError } from "./mcp.js";

/**
 * Everything the operator does directly from the UI (as opposed to through Claude): server
 * profiles, connections, port forwards, the live terminal, host keys, the secret vault, the
 * safety guard, recordings and SSH config import. Each route is a thin, validated wrapper around
 * one or two ssh-terminal MCP tools.
 */

const HOST_KEY_POLICIES = ["accept-new", "ask", "strict", "insecure"];
const SHELL_KINDS = ["auto", "bash", "sh", "zsh", "powershell", "pwsh", "cmd"];
const AUTH_METHODS = ["password", "keyPath", "key", "agent"];
const FORWARD_TOOLS = { local: "ssh_forward_local", remote: "ssh_forward_remote", dynamic: "ssh_forward_dynamic" };

const SNAPSHOT_CHARS = 200_000; // how much scrollback a newly attached terminal gets
const RECORDING_MAX_BYTES = 2_000_000;
const INPUT_MAX_CHARS = 200_000;
const BULK_TEST_CONCURRENCY = 8;
const GROUP_NAME_RE = /^[^\s,][^,]{0,62}$/; // no commas: group names travel in comma-separated lists

const str = (value) => (typeof value === "string" ? value.trim() : "");
const cap = (word) => word[0].toUpperCase() + word.slice(1);

/** Wrap an async route so failures become JSON errors with a sensible status. */
const route = (fn) => async (req, res) => {
  try {
    await fn(req, res);
  } catch (err) {
    if (res.headersSent) return;
    const status = err instanceof McpError ? (err.unreachable ? 502 : 400) : 500;
    res.status(status).json({ error: err.message ?? String(err) });
  }
};

/** ssh-terminal refuses a connection when a host key is unknown or changed, and says so in text. */
function hostKeyProblem(text) {
  const fingerprint = text.match(/SHA256:([A-Za-z0-9+/=]+)/)?.[1];
  if (!fingerprint || !/host key/i.test(text)) return null;
  return { fingerprint, kind: /\b(new|unknown)\b/i.test(text) ? "new" : "changed" };
}

/**
 * ssh_shell_write expands backslash escapes (\n, \r, \t, \e, \xNN) in its input in one pass.
 * Keystrokes from the terminal must arrive exactly as typed, so every literal backslash is sent
 * as \x5c. Control characters travel as themselves.
 */
const encodeKeys = (data) => data.replace(/\\/g, "\\x5c");

export function opsRouter({ mcp, directory, fleet, notes }) {
  const router = express.Router();

  /** Servers were removed: drop them from groups and tags, and their notes go too. */
  const forgetServers = (names) => {
    fleet.forgetServers(names);
    notes?.forget(names);
  };

  const tool = async (name, args) => {
    const result = await mcp.callTool(name, args);
    if (result.isError) throw new McpError(result.text || `${name} failed`);
    return result.text;
  };

  /** Which optional feature areas this ssh-terminal version has. */
  async function capabilities() {
    const names = new Set((await mcp.listTools()).map((t) => t.name));
    return {
      hostKeys: names.has("ssh_hostkey_list"),
      sshConfig: names.has("ssh_config_list"),
      forwards: names.has("ssh_forward_list"),
      secrets: names.has("ssh_secret_set"),
      safety: names.has("ssh_safety_get"),
      recordings: names.has("ssh_recording_list"),
      reconnect: names.has("ssh_reconnect"),
      reboot: names.has("ssh_system_reboot"),
    };
  }

  /** A profile as it is right now (not from the shared cache), for code about to change it. */
  const findHost = (name) => directory.find(name, { fresh: true });

  /** Connect to a server, identify it, disconnect, and remember how it went. */
  async function testServer(name, acceptHostFingerprint) {
    const started = Date.now();
    fleet.setTesting(name, true);
    try {
      // reuse: false gives the test a connection of its own. ssh-terminal pools connections
      // per server, and disconnecting a pooled one would cut off whoever else is using it.
      const result = await connectProfile(name, { reuse: false, label: `${name} (connection test)`, acceptHostFingerprint });
      if (result.error) {
        const failed = { ok: false, error: result.error, hostKey: result.hostKey ?? undefined };
        fleet.setTest(name, failed);
        return failed;
      }
      const connectionId = result.connection.id;
      let info = "";
      try {
        const exec = await mcp.callJson("ssh_exec", { connectionId, command: "uname -srm 2>/dev/null || ver", timeoutMs: 15_000 });
        info = (exec.stdout || exec.stderr || "").trim().split(/\r?\n/).filter(Boolean)[0] ?? "";
      } catch {
        // Connected but could not run the probe command; still a successful login.
      } finally {
        await mcp.callTool("ssh_disconnect", { connectionId }).catch(() => {});
      }
      const passed = { ok: true, info, ms: Date.now() - started, fingerprint: result.connection.hostFingerprint };
      fleet.setTest(name, passed);
      return passed;
    } catch (err) {
      const failed = { ok: false, error: err.message ?? String(err) };
      fleet.setTest(name, failed);
      return failed;
    } finally {
      fleet.setTesting(name, false);
    }
  }

  /** Connect to a saved profile. Returns { connection } or { error, hostKey? }. */
  async function connectProfile(name, { reuse = true, label, acceptHostFingerprint } = {}) {
    const args = { profile: name, readyTimeoutMs: 20_000 };
    if (!reuse) args.reuse = false;
    if (label) args.label = label;
    if (acceptHostFingerprint) args.acceptHostFingerprint = acceptHostFingerprint;
    const result = await mcp.callTool("ssh_connect", args);
    if (result.isError) return { error: result.text, hostKey: hostKeyProblem(result.text) };
    return { connection: JSON.parse(result.text).connection };
  }

  // ---- the server list and what is live ----------------------------------------------------------

  /**
   * Every saved server with its groups and last test result, plus the groups. With thousands of
   * servers this is a large document, so the client sends back the hash it already has and gets
   * a one-line "same" answer when nothing changed.
   */
  router.get(
    "/servers",
    route(async (req, res) => {
      const [{ hosts, hostsFile, byName }, caps] = await Promise.all([directory.list({ fresh: req.query.fresh === "1" }), capabilities()]);
      const membership = fleet.membership();
      const body = {
        capabilities: caps,
        hostsFile,
        hosts: hosts.map((h) => ({ ...h, groups: membership.get(h.name) ?? [], tags: fleet.tags(h.name), test: fleet.test(h.name) })),
        groups: fleet.groups(new Set(byName.keys())),
        testing: fleet.testsRunning,
      };
      const hash = createHash("sha1").update(JSON.stringify(body)).digest("base64url");
      if (req.query.hash === hash) return res.json({ same: true, hash, testing: body.testing });
      res.json({ hash, ...body });
    }),
  );

  /**
   * Export every saved server as a JSON document, with real credentials. ssh_get_host resolves
   * each profile's secrets — inline, env-var or vault — into actual values (resolvedPassword /
   * resolvedPassphrase / inline privateKey), so the file is self-contained and re-importable
   * anywhere. Each server also carries its groups and tags. Behind the console's auth, UI-only,
   * and never exposed to Claude. The file it produces contains credentials — handle it as a secret.
   */
  router.get(
    "/servers/export",
    route(async (_req, res) => {
      const { hosts } = await directory.list({ fresh: true });
      const names = hosts.map((h) => h.name);
      // Resolve each profile's secrets with bounded concurrency (one ssh_get_host per host).
      const profiles = [];
      const CONCURRENCY = 10;
      for (let i = 0; i < names.length; i += CONCURRENCY) {
        const batch = await Promise.all(
          names.slice(i, i + CONCURRENCY).map((name) => mcp.callJson("ssh_get_host", { name }).then((r) => r.profile ?? r).catch(() => null)),
        );
        for (const profile of batch) if (profile) profiles.push(profile);
      }
      // Drop ssh-terminal's bookkeeping and the redundant reference/flag fields; keep config, and
      // emit each secret once as its resolved value.
      const DROP = new Set(["createdAt", "updatedAt", "auth", "hasPassword", "hasPrivateKey", "hasPrivateKeyPath", "hasPassphrase", "password", "passphrase", "passwordSecret", "passphraseSecret", "passwordEnv", "passphraseEnv", "resolvedPassword", "resolvedPassphrase"]);
      const membership = fleet.membership();
      const servers = profiles.map((p) => {
        const out = {};
        for (const [key, value] of Object.entries(p)) if (!DROP.has(key) && value !== undefined && value !== null && value !== "") out[key] = value;
        const password = p.resolvedPassword ?? p.password;
        const passphrase = p.resolvedPassphrase ?? p.passphrase;
        if (password) out.password = password;
        if (passphrase) out.passphrase = passphrase;
        out.groups = membership.get(p.name) ?? [];
        out.tags = fleet.tags(p.name);
        return out;
      });
      const existing = new Set(servers.map((s) => s.name));
      const body = { type: "ai-cyber-operator", version: 1, exportedAt: new Date().toISOString(), servers, groups: fleet.groups(existing) };
      res.setHeader("Content-Disposition", `attachment; filename="servers-${new Date().toISOString().slice(0, 10)}.json"`);
      res.json(body);
    }),
  );

  /**
   * Import servers from an export document. Recreates each profile through ssh_add_host (which
   * stores inline secrets and accepts vault references), then restores its groups and tags.
   * mode "replace" also removes profiles not present in the file. UI-only, behind auth.
   */
  router.post(
    "/servers/import",
    route(async (req, res) => {
      const incoming = Array.isArray(req.body?.servers) ? req.body.servers : [];
      if (incoming.length === 0) return res.status(400).json({ error: "No servers to import." });
      const mode = req.body?.mode === "replace" ? "replace" : "merge";
      const PROFILE_FIELDS = ["host", "port", "username", "password", "passwordEnv", "passwordSecret", "privateKey", "privateKeyPath", "passphrase", "passphraseEnv", "passphraseSecret", "useAgent", "jumpHost", "hostKeyPolicy", "shellKind", "description"];
      const results = [];
      const kept = new Set();
      for (const entry of incoming) {
        const name = str(entry?.name);
        if (!name || !str(entry?.host) || !str(entry?.username)) {
          results.push({ name: name || "(unnamed)", error: "needs a name, host and username" });
          continue;
        }
        const args = { name };
        for (const field of PROFILE_FIELDS) {
          const value = entry[field];
          if (value === undefined || value === null || value === "") continue;
          if (field === "port") { const n = Number.parseInt(value, 10); if (Number.isInteger(n)) args.port = n; continue; }
          if (field === "useAgent") { args.useAgent = Boolean(value); continue; }
          if (field === "hostKeyPolicy" && !HOST_KEY_POLICIES.includes(value)) continue;
          if (field === "shellKind" && !SHELL_KINDS.includes(value)) continue;
          args[field] = typeof value === "string" ? value : String(value);
        }
        try {
          await tool("ssh_add_host", args);
          kept.add(name);
          const groups = Array.isArray(entry.groups) ? entry.groups.filter((g) => typeof g === "string" && GROUP_NAME_RE.test(g)) : [];
          for (const g of groups) fleet.addMembers(g, [name]);
          const tags = Array.isArray(entry.tags) ? entry.tags.filter((t) => typeof t === "string" && t.trim()) : [];
          if (tags.length) fleet.updateTags([name], { add: tags });
          results.push({ name, ok: true });
        } catch (err) {
          results.push({ name, error: err.message });
        }
      }
      for (const g of Array.isArray(req.body?.groups) ? req.body.groups : []) {
        if (!g?.name || !GROUP_NAME_RE.test(g.name)) continue;
        if (!fleet.hasGroup(g.name)) fleet.createGroup(g.name, str(g.description));
        else if (g.description) fleet.updateGroup(g.name, { description: str(g.description) });
      }
      let removed = 0;
      if (mode === "replace") {
        const { hosts } = await directory.list({ fresh: true });
        for (const host of hosts) {
          if (kept.has(host.name)) continue;
          try { await tool("ssh_remove_host", { name: host.name }); forgetServers([host.name]); removed++; } catch { /* leave it */ }
        }
      }
      directory.invalidate();
      res.json({ mode, added: results.filter((r) => r.ok).length, skipped: results.filter((r) => r.error).length, removed, results });
    }),
  );

  /** What is open right now: connections, shells and port forwards. Small, and polled often. */
  router.get(
    "/live",
    route(async (_req, res) => {
      const caps = await capabilities();
      const [connections, sessions, forwards] = await Promise.all([
        mcp.callJson("ssh_list_connections"),
        mcp.callJson("ssh_shell_list"),
        caps.forwards ? mcp.callJson("ssh_forward_list") : { forwards: [] },
      ]);
      res.json({
        connections: connections.connections ?? [],
        sessions: (sessions.sessions ?? []).filter((x) => x.state === "open"),
        forwards: forwards.forwards ?? [],
      });
    }),
  );

  // ---- server profiles ------------------------------------------------------------------------

  router.post(
    "/hosts",
    route(async (req, res) => {
      const b = req.body ?? {};
      const name = str(b.name);
      const host = str(b.host);
      const username = str(b.username);
      for (const [key, value] of Object.entries({ name, host, username })) {
        if (!value) return res.status(400).json({ error: `"${key}" is required.` });
      }
      const port = b.port === undefined || b.port === "" ? undefined : Number.parseInt(b.port, 10);
      if (port !== undefined && !(port >= 1 && port <= 65535)) {
        return res.status(400).json({ error: "Port must be between 1 and 65535." });
      }
      const method = AUTH_METHODS.includes(b.auth) ? b.auth : "password";
      const caps = await capabilities();
      const existing = await findHost(name);
      const store = b.secretStore === "env" ? "env" : caps.secrets && b.secretStore !== "plain" ? "vault" : "plain";
      const secretName = (kind) => `${name}-${kind}`;

      // The profile as it should end up.
      const want = { name, host, username, useAgent: method === "agent" };
      if (port !== undefined) want.port = port;
      if (str(b.description)) want.description = str(b.description);
      const jumpChain = str(b.jumpHost).split(",").map((hop) => hop.trim()).filter(Boolean);
      if (jumpChain.length) want.jumpHost = jumpChain.join(",");
      if (caps.hostKeys && HOST_KEY_POLICIES.includes(b.hostKeyPolicy)) want.hostKeyPolicy = b.hostKeyPolicy;
      if (caps.hostKeys && SHELL_KINDS.includes(b.shellKind)) want.shellKind = b.shellKind;

      const vaultWrites = []; // secrets to store before the profile is saved
      const kept = []; // saved values the form leaves untouched and this app cannot read back

      // How the existing profile holds a password or passphrase, if at all.
      const heldAs = (kind) => {
        if (!existing) return "none";
        if (existing[`${kind}Secret`]) return "secret";
        if (existing[`${kind}Env`]) return "env";
        return existing[`has${cap(kind)}`] ? "plain" : "none";
      };

      /** A typed secret goes to the vault or the profile; a blank one keeps what is saved. */
      const credential = (kind, typed, { required, label }) => {
        if (typed) {
          if (store === "vault") {
            vaultWrites.push({ name: secretName(kind), value: typed });
            want[`${kind}Secret`] = secretName(kind);
          } else {
            want[kind] = typed;
          }
          return null;
        }
        const held = heldAs(kind);
        if (held === "secret") want[`${kind}Secret`] = existing[`${kind}Secret`];
        else if (held === "env") want[`${kind}Env`] = existing[`${kind}Env`];
        else if (held === "plain") kept.push(kind);
        else if (required) return `Enter the ${label}.`;
        return null;
      };

      let problem = null;
      if (method === "password") {
        if (store === "env") {
          const variable = str(b.passwordEnv);
          if (!variable) problem = "Enter the name of the environment variable that holds the password.";
          else want.passwordEnv = variable;
        } else {
          problem = credential("password", typeof b.password === "string" ? b.password : "", { required: true, label: "password" });
        }
      } else if (method === "keyPath" || method === "key") {
        if (method === "keyPath") {
          if (str(b.privateKeyPath)) want.privateKeyPath = str(b.privateKeyPath);
          else if (existing?.hasPrivateKeyPath) kept.push("privateKeyPath");
          else problem = "Enter the path to the private key file.";
        } else {
          const key = typeof b.privateKey === "string" ? b.privateKey.trim() : "";
          if (key) want.privateKey = `${key}\n`;
          else if (existing?.hasPrivateKey) kept.push("privateKey");
          else problem = "Paste the private key.";
        }
        problem ??= credential("passphrase", typeof b.passphrase === "string" ? b.passphrase : "", { required: false });
      }
      if (problem) return res.status(400).json({ error: problem });

      // What the existing profile holds that the new one should not. ssh_add_host merges and
      // ignores empty values: plain secrets can be cleared one by one, but references, the jump
      // host and the notes only go away when the profile is deleted and saved again.
      const clearable = [];
      let rebuild = false;
      if (existing) {
        const holds = {
          password: heldAs("password") === "plain",
          passphrase: heldAs("passphrase") === "plain",
          privateKey: existing.hasPrivateKey,
          privateKeyPath: existing.hasPrivateKeyPath,
        };
        for (const [field, present] of Object.entries(holds)) {
          if (present && want[field] === undefined && !kept.includes(field)) clearable.push(field);
        }
        for (const field of ["passwordSecret", "passwordEnv", "passphraseSecret", "passphraseEnv", "jumpHost", "description", "hostKeyPolicy", "shellKind"]) {
          if (existing[field] && want[field] === undefined) rebuild = true;
        }
      }
      if (rebuild && kept.length) {
        const names = { password: "password", passphrase: "key passphrase", privateKey: "private key", privateKeyPath: "key file path" };
        return res.status(400).json({
          error: `This change rewrites the saved profile, and the saved ${kept.map((k) => names[k]).join(" and ")} can't be read back to carry over. Enter it again, then save.`,
        });
      }

      for (const secret of vaultWrites) await tool("ssh_secret_set", secret);
      if (rebuild) await tool("ssh_remove_host", { name });
      const saved = await mcp.callJson("ssh_add_host", want);
      if (!rebuild) {
        for (const field of clearable) await mcp.callTool("ssh_clear_host_secret", { name, field });
      }
      // Drop vault entries this app created for the profile that it no longer points at.
      if (existing && caps.secrets) {
        for (const kind of ["password", "passphrase"]) {
          if (existing[`${kind}Secret`] === secretName(kind) && want[`${kind}Secret`] !== secretName(kind)) {
            await mcp.callTool("ssh_secret_remove", { name: secretName(kind) });
          }
        }
      }
      directory.invalidate();
      if (str(b.group)) fleet.addMembers(str(b.group), [name]);
      res.json({ profile: (await findHost(name)) ?? saved.profile });
    }),
  );

  /**
   * Add many servers at once: one line each, sharing one way of signing in. Existing names are
   * left alone. A shared password goes to the vault once and every new profile points at it.
   */
  router.post(
    "/hosts/bulk",
    route(async (req, res) => {
      const b = req.body ?? {};
      const entries = Array.isArray(b.entries) ? b.entries.slice(0, 20_000) : [];
      if (entries.length === 0) return res.status(400).json({ error: "List at least one server." });
      const d = b.defaults ?? {};
      const method = AUTH_METHODS.includes(d.auth) ? d.auth : "agent";
      const caps = await capabilities();
      const group = str(b.group);

      const shared = { useAgent: method === "agent" };
      if (str(d.jumpHost)) shared.jumpHost = str(d.jumpHost).split(",").map((hop) => hop.trim()).filter(Boolean).join(",");
      if (caps.hostKeys && HOST_KEY_POLICIES.includes(d.hostKeyPolicy)) shared.hostKeyPolicy = d.hostKeyPolicy;
      if (caps.hostKeys && SHELL_KINDS.includes(d.shellKind)) shared.shellKind = d.shellKind;
      const secretFor = async (kind, value) => {
        if (!value) return;
        if (caps.secrets) {
          const secret = `${group || "bulk"}-${kind}-${Date.now().toString(36)}`;
          await tool("ssh_secret_set", { name: secret, value });
          shared[`${kind}Secret`] = secret;
        } else {
          shared[kind] = value;
        }
      };
      if (method === "password") {
        if (!d.password) return res.status(400).json({ error: "Enter the password these servers share." });
        await secretFor("password", d.password);
      } else if (method === "keyPath") {
        if (!str(d.privateKeyPath)) return res.status(400).json({ error: "Enter the path to the private key file." });
        shared.privateKeyPath = str(d.privateKeyPath);
        await secretFor("passphrase", typeof d.passphrase === "string" ? d.passphrase : "");
      } else if (method === "key") {
        return res.status(400).json({ error: "Use a key file, the SSH agent or a shared password when adding servers in bulk." });
      }

      const { byName } = await directory.list({ fresh: true });
      const results = [];
      const added = [];
      const seen = new Set();
      for (const entry of entries) {
        const name = str(entry?.name);
        const host = str(entry?.host);
        const username = str(entry?.username) || str(d.username);
        const port = entry?.port ? Number.parseInt(entry.port, 10) : d.port ? Number.parseInt(d.port, 10) : undefined;
        let error = null;
        if (!name || !host) error = "needs a name and a host";
        else if (!username) error = "no username (give one on the line or as the default)";
        else if (port !== undefined && !(port >= 1 && port <= 65535)) error = "port must be 1-65535";
        else if (byName.has(name)) error = "a server with this name already exists";
        else if (seen.has(name)) error = "listed twice";
        if (!error) {
          seen.add(name);
          const args = { ...shared, name, host, username };
          if (port !== undefined) args.port = port;
          if (str(entry.description)) args.description = str(entry.description);
          const result = await mcp.callTool("ssh_add_host", args);
          if (result.isError) error = result.text;
          else added.push(name);
        }
        results.push({ name: name || host || "(blank)", ok: !error, error });
      }
      directory.invalidate();
      if (group && added.length) fleet.addMembers(group, added);
      res.json({ added: added.length, skipped: results.length - added.length, results: results.filter((r) => !r.ok).slice(0, 200) });
    }),
  );

  /** Remove many servers at once. */
  router.post(
    "/hosts/bulk-delete",
    route(async (req, res) => {
      const names = Array.isArray(req.body?.names) ? req.body.names.filter((n) => typeof n === "string") : [];
      const { byName } = await directory.list({ fresh: true });
      const removed = [];
      for (const name of names) {
        const existing = byName.get(name);
        if (!existing) continue;
        const result = await mcp.callTool("ssh_remove_host", { name });
        if (result.isError) continue;
        removed.push(name);
        for (const kind of ["password", "passphrase"]) {
          if (existing[`${kind}Secret`] === `${name}-${kind}`) await mcp.callTool("ssh_secret_remove", { name: `${name}-${kind}` });
        }
      }
      directory.invalidate();
      forgetServers(removed);
      res.json({ removed: removed.length });
    }),
  );

  /** Test many servers in the background, a few at a time. Results show up in /servers. */
  router.post(
    "/servers/test",
    route(async (req, res) => {
      const { byName } = await directory.list();
      const names = (Array.isArray(req.body?.names) ? req.body.names : []).filter((n) => byName.has(n));
      const queue = [...names];
      for (const name of queue) fleet.setTesting(name, true);
      const worker = async () => {
        for (let name = queue.shift(); name !== undefined; name = queue.shift()) await testServer(name);
      };
      for (let i = 0; i < Math.min(BULK_TEST_CONCURRENCY, names.length); i++) worker();
      res.json({ started: names.length });
    }),
  );

  router.delete(
    "/hosts/:name",
    route(async (req, res) => {
      const name = req.params.name;
      const existing = await findHost(name);
      const message = await tool("ssh_remove_host", { name });
      for (const kind of ["password", "passphrase"]) {
        if (existing?.[`${kind}Secret`] === `${name}-${kind}`) await mcp.callTool("ssh_secret_remove", { name: `${name}-${kind}` });
      }
      directory.invalidate();
      forgetServers([name]);
      res.json({ ok: true, message });
    }),
  );

  /** Connect, run a harmless identification command, disconnect. */
  router.post(
    "/hosts/:name/test",
    route(async (req, res) => {
      res.json(await testServer(req.params.name, str(req.body?.acceptHostFingerprint) || undefined));
    }),
  );

  // ---- SSH config import ----------------------------------------------------------------------

  router.get(
    "/ssh-config",
    route(async (_req, res) => {
      const [config, saved] = await Promise.all([mcp.callJson("ssh_config_list"), directory.list({ fresh: true })]);
      const names = new Set(saved.byName.keys());
      res.json({ hosts: (config.hosts ?? []).map((entry) => ({ ...entry, imported: names.has(entry.alias) })) });
    }),
  );

  router.post(
    "/ssh-config/import",
    route(async (req, res) => {
      const alias = str(req.body?.alias);
      if (!alias) return res.status(400).json({ error: "Pick a host to import." });
      const args = { alias };
      if (str(req.body?.name)) args.name = str(req.body.name);
      const message = await tool("ssh_config_import", args);
      directory.invalidate();
      res.json({ ok: true, message });
    }),
  );

  router.post(
    "/ssh-config/import-all",
    route(async (req, res) => {
      const args = str(req.body?.prefix) ? { prefix: str(req.body.prefix) } : {};
      const message = await tool("ssh_config_import_all", args);
      directory.invalidate();
      res.json({ ok: true, message });
    }),
  );

  // ---- connections and port forwards ----------------------------------------------------------

  router.delete(
    "/connections/:id",
    route(async (req, res) => {
      res.json({ ok: true, message: await tool("ssh_disconnect", { connectionId: req.params.id }) });
    }),
  );

  router.post(
    "/connections/:id/reconnect",
    route(async (req, res) => {
      res.json(await mcp.callJson("ssh_reconnect", { connectionId: req.params.id }));
    }),
  );

  /** Reboot the server behind a connection. The operator confirmed in the UI, hence confirm: true. */
  router.post(
    "/connections/:id/reboot",
    route(async (req, res) => {
      res.json({ ok: true, message: await tool("ssh_system_reboot", { connectionId: req.params.id, confirm: true }) });
    }),
  );

  router.post(
    "/connections/:id/forwards",
    route(async (req, res) => {
      const b = req.body ?? {};
      const toolName = FORWARD_TOOLS[b.type];
      if (!toolName) return res.status(400).json({ error: "Choose a forward type." });
      const portOf = (value, label) => {
        const n = Number.parseInt(value, 10);
        if (!(n >= 1 && n <= 65535)) throw new McpError(`${label} must be a port between 1 and 65535.`);
        return n;
      };
      const args = { connectionId: req.params.id, bindPort: portOf(b.bindPort, "The listening port") };
      if (str(b.bindHost)) args.bindHost = str(b.bindHost);
      if (b.type === "local") {
        if (!str(b.targetHost)) return res.status(400).json({ error: "Enter the destination host." });
        args.targetHost = str(b.targetHost);
        args.targetPort = portOf(b.targetPort, "The destination port");
      } else if (b.type === "remote") {
        if (str(b.targetHost)) args.localHost = str(b.targetHost);
        args.localPort = portOf(b.targetPort, "The destination port");
      }
      res.json(await mcp.callJson(toolName, args));
    }),
  );

  router.delete(
    "/connections/:id/forwards/:forwardId",
    route(async (req, res) => {
      res.json({ ok: true, message: await tool("ssh_forward_close", { connectionId: req.params.id, forwardId: req.params.forwardId }) });
    }),
  );

  // ---- shells and the live terminal -----------------------------------------------------------

  /** Open a shell on a saved server for the operator's own terminal. */
  router.post(
    "/shells",
    route(async (req, res) => {
      const profile = str(req.body?.profile);
      let connectionId = str(req.body?.connectionId);
      if (!connectionId) {
        if (!profile) return res.status(400).json({ error: "Pick a server." });
        const result = await connectProfile(profile, { acceptHostFingerprint: str(req.body?.acceptHostFingerprint) || undefined });
        if (result.error) return res.status(400).json({ error: result.error, hostKey: result.hostKey });
        connectionId = result.connection.id;
      }
      const args = { connectionId, label: "console" };
      const cols = Number.parseInt(req.body?.cols, 10);
      const rows = Number.parseInt(req.body?.rows, 10);
      if (cols >= 20 && cols <= 500) args.cols = cols;
      if (rows >= 5 && rows <= 200) args.rows = rows;
      const opened = await mcp.callJson("ssh_shell_open", args);
      res.json({ session: opened.session, profile });
    }),
  );

  router.delete(
    "/sessions/:id",
    route(async (req, res) => {
      res.json({ ok: true, message: await tool("ssh_shell_close", { sessionId: req.params.id }) });
    }),
  );

  /**
   * Live output of one shell as server-sent events: a snapshot of recent scrollback, then every
   * new chunk as it arrives. Output is raw (escape codes intact) for the terminal emulator.
   */
  router.get("/sessions/:id/stream", async (req, res) => {
    const sessionId = req.params.id;
    res.set({ "Content-Type": "text/event-stream", "Cache-Control": "no-cache, no-transform", Connection: "keep-alive", "X-Accel-Buffering": "no" });
    res.flushHeaders();
    const gone = new AbortController();
    const send = (event) => res.write(`data: ${JSON.stringify(event)}\n\n`);
    const heartbeat = setInterval(() => res.write(": keep-alive\n\n"), 20_000);
    req.on("close", () => gone.abort());
    try {
      const { session } = await mcp.callJson("ssh_shell_status", { sessionId });
      let offset = Math.max(0, session.nextOffset - SNAPSHOT_CHARS);
      const first = await mcp.callJson("ssh_shell_read", { sessionId, sinceOffset: offset, stripAnsi: false });
      offset = first.nextOffset;
      send({ type: "snapshot", output: first.output ?? "", cols: session.cols, rows: session.rows, session });
      while (!gone.signal.aborted) {
        // Long poll: returns the moment visible output arrives, or 20 ms after output that is
        // only escape codes (cursor moves), or after the timeout with nothing.
        const chunk = await mcp.callJson(
          "ssh_shell_wait",
          { sessionId, sinceOffset: offset, pattern: "[\\s\\S]", idleMs: 20, timeoutMs: 25_000, stripAnsi: false },
          { signal: gone.signal },
        );
        if (Number.isInteger(chunk.nextOffset)) offset = chunk.nextOffset;
        if (chunk.output) {
          send({ type: "chunk", output: chunk.output });
          await new Promise((resolve) => setTimeout(resolve, 25)); // let a burst gather into one chunk
        }
        if (chunk.state && chunk.state !== "open") break;
      }
      if (!gone.signal.aborted) send({ type: "closed" });
    } catch (err) {
      if (!gone.signal.aborted) send({ type: "closed", message: err.message });
    } finally {
      clearInterval(heartbeat);
      res.end();
    }
  });

  /** Keystrokes from the operator's terminal. */
  router.post(
    "/sessions/:id/input",
    route(async (req, res) => {
      const data = req.body?.data;
      if (typeof data !== "string" || !data || data.length > INPUT_MAX_CHARS) return res.status(400).json({ error: "Nothing to send." });
      // confirm: true because the safety guard exists to slow an agent down; here the operator
      // is typing the command themselves.
      await tool("ssh_shell_write", { sessionId: req.params.id, data: encodeKeys(data), confirm: true });
      res.json({ ok: true });
    }),
  );

  router.post(
    "/sessions/:id/resize",
    route(async (req, res) => {
      const cols = Math.min(500, Math.max(20, Number.parseInt(req.body?.cols, 10) || 0));
      const rows = Math.min(200, Math.max(5, Number.parseInt(req.body?.rows, 10) || 0));
      await tool("ssh_shell_resize", { sessionId: req.params.id, cols, rows });
      res.json({ ok: true, cols, rows });
    }),
  );

  // ---- host keys ------------------------------------------------------------------------------

  router.get(
    "/hostkeys",
    route(async (_req, res) => {
      res.json(await mcp.callJson("ssh_hostkey_list"));
    }),
  );

  router.post(
    "/hostkeys",
    route(async (req, res) => {
      const b = req.body ?? {};
      const host = str(b.host);
      const fingerprintSha256 = str(b.fingerprintSha256).replace(/^SHA256:/, "");
      if (!host || !fingerprintSha256) return res.status(400).json({ error: "Host and fingerprint are required." });
      const args = { host, fingerprintSha256 };
      const port = Number.parseInt(b.port, 10);
      if (port >= 1 && port <= 65535) args.port = port;
      if (str(b.keyType)) args.keyType = str(b.keyType);
      if (str(b.base64Key)) args.base64Key = str(b.base64Key);
      res.json({ ok: true, message: await tool("ssh_hostkey_accept", args) });
    }),
  );

  // ---- secret vault ---------------------------------------------------------------------------

  router.get(
    "/secrets",
    route(async (_req, res) => {
      const [vault, saved] = await Promise.all([mcp.callJson("ssh_secret_list"), directory.list()]);
      const usedBy = {};
      for (const host of saved.hosts ?? []) {
        for (const ref of [host.passwordSecret, host.passphraseSecret]) if (ref) (usedBy[ref] ??= []).push(host.name);
      }
      res.json({ secrets: (vault.secrets ?? []).map((name) => ({ name, usedBy: usedBy[name] ?? [] })), vault: vault.vault });
    }),
  );

  router.put(
    "/secrets/:name",
    route(async (req, res) => {
      const value = req.body?.value;
      if (typeof value !== "string" || !value) return res.status(400).json({ error: "Enter the secret value." });
      await tool("ssh_secret_set", { name: req.params.name, value });
      res.json({ ok: true });
    }),
  );

  router.delete(
    "/secrets/:name",
    route(async (req, res) => {
      res.json({ ok: true, message: await tool("ssh_secret_remove", { name: req.params.name }) });
    }),
  );

  // ---- safety guard ---------------------------------------------------------------------------

  router.get(
    "/safety",
    route(async (_req, res) => {
      res.json(await mcp.callJson("ssh_safety_get"));
    }),
  );

  router.put(
    "/safety",
    route(async (req, res) => {
      const b = req.body ?? {};
      const list = (value) => (Array.isArray(value) ? value.map(str).filter(Boolean) : undefined);
      const args = {};
      if (typeof b.enabled === "boolean") args.enabled = b.enabled;
      if (list(b.allowlist)) args.allowlist = list(b.allowlist);
      if (list(b.denylist)) args.denylist = list(b.denylist);
      await tool("ssh_safety_set", args);
      res.json(await mcp.callJson("ssh_safety_get"));
    }),
  );

  // ---- recordings -----------------------------------------------------------------------------

  router.get(
    "/recordings",
    route(async (_req, res) => {
      const { recordings = [] } = await mcp.callJson("ssh_recording_list");
      recordings.sort((a, b) => String(b.mtime).localeCompare(String(a.mtime)));
      res.json({ recordings });
    }),
  );

  router.get(
    "/recordings/:sessionId",
    route(async (req, res) => {
      res.json(await mcp.callJson("ssh_recording_read", { sessionId: req.params.sessionId, maxBytes: RECORDING_MAX_BYTES }));
    }),
  );

  // ---- groups ---------------------------------------------------------------------------------

  const groupName = (value) => {
    const name = str(value);
    if (!GROUP_NAME_RE.test(name)) throw new McpError("A group name is 1 to 63 characters and cannot contain a comma.");
    return name;
  };
  const serverNames = (value) => (Array.isArray(value) ? value.filter((n) => typeof n === "string" && n) : []);
  router.post(
    "/servers/tags",
    route(async (req, res) => {
      const names = serverNames(req.body?.names);
      const add = req.body?.add ?? [];
      const remove = req.body?.remove ?? [];
      const valid = (tags) => Array.isArray(tags) && tags.every((tag) => typeof tag === "string" && tag === tag.trim() && tag.length > 0 && tag.length <= 63 && !/[,\x00-\x1f\x7f]/.test(tag));
      if (!names.length || !valid(add) || !valid(remove) || (!add.length && !remove.length)) return res.status(400).json({ error: "Select servers and provide valid tags of 1 to 63 characters without commas." });
      const { byName } = await directory.list();
      if (names.some((name) => !byName.has(name))) return res.status(400).json({ error: "One or more selected servers no longer exist." });
      fleet.updateTags(names, { add, remove });
      res.json({ ok: true });
    }),
  );
  /** Group routes report plain mistakes (duplicate name, unknown group) as 400s. */
  const groupRoute = (fn) =>
    route(async (req, res) => {
      try {
        await fn(req, res);
      } catch (err) {
        if (err instanceof McpError) throw err;
        res.status(400).json({ error: err.message });
      }
    });

  router.post(
    "/groups",
    groupRoute(async (req, res) => {
      const name = groupName(req.body?.name);
      fleet.createGroup(name, str(req.body?.description), serverNames(req.body?.members));
      res.json({ ok: true, name });
    }),
  );

  router.patch(
    "/groups/:name",
    groupRoute(async (req, res) => {
      const rename = req.body?.name === undefined ? undefined : groupName(req.body.name);
      fleet.updateGroup(req.params.name, { rename, description: req.body?.description === undefined ? undefined : str(req.body.description) });
      res.json({ ok: true, name: rename ?? req.params.name });
    }),
  );

  router.delete(
    "/groups/:name",
    groupRoute(async (req, res) => {
      fleet.deleteGroup(req.params.name);
      res.json({ ok: true });
    }),
  );

  router.post(
    "/groups/:name/members",
    groupRoute(async (req, res) => {
      const name = groupName(req.params.name);
      const add = serverNames(req.body?.add);
      const remove = serverNames(req.body?.remove);
      if (add.length) fleet.addMembers(name, add);
      if (remove.length) fleet.removeMembers(name, remove);
      res.json({ ok: true });
    }),
  );

  return router;
}
