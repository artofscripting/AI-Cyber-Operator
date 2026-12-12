import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import express from "express";
import { Fleet } from "../src/fleet.js";
import { opsRouter } from "../src/ops.js";

test("server tags persist independently of groups and are removed with servers", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "csm-fleet-test-"));
  const file = path.join(dir, "fleet.json");
  try {
    const fleet = new Fleet(file);
    fleet.createGroup("production", "", ["web"]);
    fleet.updateTags(["web", "db"], { add: ["linux", "production"] });
    fleet.updateTags(["db"], { remove: ["production"] });
    await delay(500);
    const restored = new Fleet(file);
    await restored.load();
    assert.deepEqual(restored.tags("web"), ["linux", "production"]);
    assert.deepEqual(restored.tags("db"), ["linux"]);
    assert.deepEqual(restored.membership().get("web"), ["production"]);
    restored.forgetServers(["web"]);
    assert.deepEqual(restored.tags("web"), []);
    await delay(500);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("server tag API validates updates and returns tags in the directory", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "csm-tag-api-"));
  const fleet = new Fleet(path.join(dir, "fleet.json"));
  const hosts = [{ name: "web", host: "example", username: "admin" }];
  const directory = { list: async () => ({ hosts, byName: new Map(hosts.map((host) => [host.name, host])) }) };
  const app = express();
  app.use(express.json());
  app.use("/api", opsRouter({ fleet, directory, mcp: { listTools: async () => [] } }));
  const server = await new Promise((resolve) => { const listener = app.listen(0, "127.0.0.1", () => resolve(listener)); });
  const base = `http://127.0.0.1:${server.address().port}/api`;
  try {
    const update = (body) => fetch(`${base}/servers/tags`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    assert.equal((await update({ names: ["web"], add: ["production"] })).status, 200);
    const listing = await (await fetch(`${base}/servers`)).json();
    assert.deepEqual(listing.hosts[0].tags, ["production"]);
    assert.equal((await update({ names: ["missing"], add: ["production"] })).status, 400);
    assert.equal((await update({ names: ["web"], add: ["invalid,tag"] })).status, 400);
    assert.equal((await update({ names: ["web"], remove: ["production"] })).status, 200);
    assert.deepEqual((await (await fetch(`${base}/servers`)).json()).hosts[0].tags, []);
    await delay(500);
  } finally {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    await fs.rm(dir, { recursive: true, force: true });
  }
});