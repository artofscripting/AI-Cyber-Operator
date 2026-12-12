// End-to-end tests of standalone.html in a real browser, against tests/mock-server.mjs.
import { test, expect } from "@playwright/test";

const SETTINGS = { provider: "openai", url: "http://127.0.0.1:5599/v1", key: "test-ai-key", model: "mock", sshUrl: "http://127.0.0.1:5599/mcp", sshKey: "test-token", autoRun: true, mcpServers: [] };
const WEB = { id: "s1", name: "web-01", host: "10.0.0.5", username: "ubuntu", authType: "agent", tags: [], groups: ["web"], os: { pretty: "Debian 12", family: "linux", id: "debian", version: "12" } };

/** Open the page with this browser storage already in place. */
async function open(page, storage = {}) {
  await page.goto("/");
  await page.evaluate((items) => {
    localStorage.clear();
    for (const [k, v] of Object.entries(items)) localStorage.setItem(`csm1.${k}`, JSON.stringify(v));
  }, storage);
  await page.reload();
  await page.waitForFunction(() => typeof window.aco === "object");
}
const log = async (request) => (await request.get("/log")).json();
const reset = (request) => request.post("/reset");
/** Send a message in the open chat and wait for the turn to finish. */
async function send(page, text) {
  await page.fill("#prompt", text);
  await page.press("#prompt", "Enter");
  await page.waitForFunction(() => {
    const chat = window.aco.state.chats.find((c) => c.id === window.aco.state.chatId);
    return chat && !window.aco.runs.has(chat.id) && chat.items.at(-1)?.role === "assistant";
  });
}

let problems = [];
test.beforeEach(({ page }) => {
  problems = [];
  page.on("pageerror", (err) => problems.push(err.message));
  page.on("console", (msg) => /Content Security Policy|Refused to/.test(msg.text()) && problems.push(msg.text()));
});
test.afterEach(() => {
  expect(problems, "no page errors or CSP violations").toEqual([]);
});

test("the page starts under its Content-Security-Policy and migrates an old chat", async ({ page }) => {
  await open(page, { settings: SETTINGS, servers: [WEB], chat: [{ role: "user", content: "old question" }, { role: "assistant", content: "old answer", tools: [] }] });
  await expect(page.locator(".chat-tab")).toHaveCount(1);
  await expect(page.locator(".chat-tab-title")).toHaveText("old question");
  expect(await page.evaluate(() => localStorage.getItem("csm1.chat"))).toBeNull();
});

test("two chats run commands at the same time on their own ssh-terminal sessions", async ({ page, request }) => {
  await open(page, { settings: SETTINGS, servers: [WEB], targets: ["s1"] });
  await reset(request);
  await page.fill("#prompt", "please sleep 2 on web-01");
  await page.press("#prompt", "Enter");
  await page.click("#chat-new");
  await send(page, "please sleep 2 on web-01 too");
  await page.waitForFunction(() => window.aco.state.chats.every((c) => !window.aco.runs.has(c.id)));
  const { maxInFlight } = await log(request);
  expect(maxInFlight).toBe(2);
  await expect(page.locator(".chat-tab .unread-dot")).toHaveCount(1);
});

test("command output is masked before it is kept or sent to the AI", async ({ page, request }) => {
  await open(page, { settings: SETTINGS, servers: [WEB], targets: ["s1"] });
  const masked = await page.evaluate(() => window.aco.maskSecrets("api_key = abcd1234efgh\npostgres://app:s3cret@db/app\nAKIAIOSFODNN7EXAMPLE\nuptime 3 days"));
  expect(masked).not.toMatch(/abcd1234efgh|s3cret|AKIAIOSFODNN7EXAMPLE/);
  expect(masked).toContain("uptime 3 days");
  await reset(request);
  await send(page, "please sleep 1 on web-01");
  const stored = await page.evaluate(() => JSON.stringify(window.aco.state.chats.at(-1).items));
  expect(stored).toContain("slept via");
});

test("compress and clear change what the AI is sent", async ({ page, request }) => {
  await open(page, { settings: SETTINGS, servers: [WEB], targets: ["s1"] });
  await send(page, "first message");
  await reset(request);
  await page.click("#ctx-compress");
  await expect(page.locator(".cut-line")).toContainText("Context compressed");
  await reset(request);
  await send(page, "after compress");
  let { log: requests } = await log(request);
  expect(requests[0].users).toEqual(["after compress"]);
  expect(requests[0].system).toContain("Handoff");
  page.once("dialog", (d) => d.accept());
  await page.click("#ctx-clear");
  await reset(request);
  await send(page, "after clear");
  ({ log: requests } = await log(request));
  expect(requests[0].system).not.toContain("Handoff");
});

test("server credentials go to ssh-terminal and are never stored in the browser", async ({ page, request }) => {
  await open(page, { settings: SETTINGS, servers: [{ ...WEB, authType: "password", password: "old-browser-pw" }] });
  // Credentials an earlier version saved: moved to ssh-terminal in one click.
  await expect(page.locator("#cred-banner")).toBeVisible();
  page.once("dialog", (d) => d.accept());
  await page.locator("#cred-banner button", { hasText: "Move to ssh-terminal" }).click();
  await expect(page.locator("#cred-banner")).toBeHidden();
  let sent = (await log(request)).added;
  expect(sent.at(-1)).toMatchObject({ name: "web-01", password: "old-browser-pw" });

  // A new server: the password goes to ssh-terminal only.
  await page.click("#add-server");
  await page.fill('#server-form [name="name"]', "db-01");
  await page.fill('#server-form [name="host"]', "10.0.0.6");
  await page.fill('#server-form [name="username"]', "root");
  await page.selectOption('#server-form [name="authType"]', "password");
  await page.fill('#server-form [name="password"]', "typed-pw-123");
  await page.click('#server-form [type="submit"]');
  await expect(page.locator("#server-dialog")).not.toBeVisible();
  sent = (await log(request)).added;
  expect(sent.at(-1)).toMatchObject({ name: "db-01", password: "typed-pw-123" });
  const stored = await page.evaluate(() => Object.values(localStorage).join("\n"));
  expect(stored).not.toMatch(/old-browser-pw|typed-pw-123/);

  // Exports carry no credentials and no keys.
  await page.click('#views [data-view="servers"]');
  const download = page.waitForEvent("download");
  await page.click("#srv-export");
  const file = JSON.parse(await (await (await download).createReadStream()).toArray().then((chunks) => Buffer.concat(chunks).toString()));
  expect(file.settings.key).toBe("");
  expect(file.settings.sshKey).toBe("");
  expect(JSON.stringify(file.servers)).not.toMatch(/"(password|privateKey|passphrase)":/);
});

test("a passphrase encrypts what the page stores, and opens it again", async ({ page }) => {
  await open(page, { settings: SETTINGS, servers: [WEB] });
  await page.click('#views [data-view="settings"]');
  await page.fill("#lock-new", "correct horse battery");
  await page.fill("#lock-new2", "correct horse battery");
  await page.click("#lock-on");
  await expect(page.locator("#lock-set-msg")).toContainText("Done", { timeout: 30_000 });
  const raw = await page.evaluate(() => Object.values(localStorage).join("\n"));
  expect(raw).not.toContain("test-ai-key");
  expect(raw).not.toContain("10.0.0.5");

  await page.reload();
  await expect(page.locator("#lock-screen")).toBeVisible();
  await page.fill("#lock-pass", "wrong passphrase");
  await page.click('#lock-form [type="submit"]');
  await expect(page.locator("#lock-msg")).toContainText("does not open", { timeout: 30_000 });
  await page.fill("#lock-pass", "correct horse battery");
  await page.click('#lock-form [type="submit"]');
  await page.waitForFunction(() => typeof window.aco === "object", null, { timeout: 30_000 });
  expect(await page.evaluate(() => window.aco.state.servers.map((s) => s.host))).toEqual(["10.0.0.5"]);
});

test("an MCP server set to load on demand is loaded only when a chat needs it", async ({ page, request }) => {
  await open(page, { settings: { ...SETTINGS, mcpServers: [{ id: "g1", name: "Graphing", url: "http://127.0.0.1:5599/graph", key: "", enabled: true }] }, servers: [WEB], targets: ["s1"] });
  await reset(request);
  await send(page, "hello");
  expect((await log(request)).log.at(-1).tools).toContain("load_tools");
  await reset(request);
  await send(page, "draw a chart of load");
  const steps = (await log(request)).log.map((r) => r.tools.length);
  expect(steps[0]).toBeLessThan(steps.at(-1));
});

test("provider presets fill in the endpoint", async ({ page }) => {
  await open(page, { settings: SETTINGS });
  await page.click('#views [data-view="settings"]');
  await page.selectOption("#set-preset", "bedrock");
  await expect(page.locator("#set-url")).toHaveValue(/bedrock-mantle\.us-east-1\.api\.aws\/anthropic/);
  await expect(page.locator("#set-auth")).toHaveValue("bearer");
  await expect(page.locator("#set-model")).toHaveValue("anthropic.claude-opus-5-5");
});
