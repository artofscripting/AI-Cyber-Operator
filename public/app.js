// AI Cyber Operator — browser client: sidebar, chat with Claude, and the server form.
// The Terminal view lives in terminal.js; Security, Recordings and the smaller dialogs in tools.js.

import { $, h, api, store, esc, fmtDuration, fmtAgo, confirmButton, state, actions, emit, fill, authLabel, targetedServers, saveTargets, plural, narrow } from "./core.js";
import "./terminal.js";
import "./tools.js";
import "./servers.js";
import "./runs.js";
import { lineDiff, hunks } from "./diff.js";

// ================================================================================================
// Markdown (small, escaping-first renderer for Claude's replies)
// ================================================================================================

function inline(src) {
  return src
    .split(/(`[^`\n]+`)/g)
    .map((part) => {
      if (part.length > 2 && part.startsWith("`") && part.endsWith("`")) return `<code>${esc(part.slice(1, -1))}</code>`;
      return esc(part)
        .replace(/\*\*([^*\n]+?)\*\*/g, "<strong>$1</strong>")
        .replace(/(^|[\s(])\*([^*\s][^*\n]*?)\*(?=[\s).,;:!?]|$)/g, "$1<em>$2</em>")
        .replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
    })
    .join("");
}

const LIST_RE = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/;
const ROW_RE = /^\s*\|.*\|\s*$/;
const DIVIDER_RE = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;
const cells = (line) => line.trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim());

/** A list item's body: plain inline text, or nested blocks (paragraphs, code) when it spans lines. */
function itemHtml(itemLines) {
  while (itemLines.length > 1 && itemLines.at(-1).trim() === "") itemLines.pop();
  if (itemLines.length === 1) return inline(itemLines[0]);
  const html = md(itemLines.join("\n"));
  const single = html.startsWith("<p>") && html.endsWith("</p>") && html.indexOf("<p>", 3) === -1;
  return single ? html.slice(3, -4) : html;
}

function listHtml(lines, start) {
  const entries = [];
  let i = start;
  let inFence = false;
  const dedent = (line, pad) => line.slice(Math.min(pad, line.search(/\S|$/)));
  while (i < lines.length) {
    const line = lines[i];
    const current = entries.at(-1);
    if (inFence) {
      // Inside a code block that belongs to the item: take every line as-is until it closes.
      current.lines.push(dedent(line, current.pad));
      if (/^\s*```\s*$/.test(line)) inFence = false;
    } else if (LIST_RE.test(line)) {
      const m = line.match(LIST_RE);
      entries.push({ indent: m[1].length, ordered: /\d/.test(m[2]), pad: m[1].length + m[2].length + 1, lines: [m[3]] });
    } else if (current && /^\s*$/.test(line)) {
      // A blank line stays in the list only when the next line continues it.
      const next = lines[i + 1] ?? "";
      if (!LIST_RE.test(next) && !/^\s{2,}\S/.test(next)) break;
      current.lines.push("");
    } else if (current && /^\s{2,}\S/.test(line)) {
      if (/^\s*```/.test(line)) inFence = true;
      current.lines.push(dedent(line, current.pad));
    } else {
      break;
    }
    i++;
  }
  let html = "";
  const stack = [];
  for (const entry of entries) {
    while (stack.length && entry.indent < stack.at(-1).indent) html += `</li></${stack.pop().tag}>`;
    if (!stack.length || entry.indent > stack.at(-1).indent) {
      const tag = entry.ordered ? "ol" : "ul";
      html += `<${tag}>`;
      stack.push({ indent: entry.indent, tag });
    } else {
      html += "</li>";
    }
    html += `<li>${itemHtml(entry.lines)}`;
  }
  while (stack.length) html += `</li></${stack.pop().tag}>`;
  return [html, i];
}

function md(src) {
  const lines = src.replace(/\r\n?/g, "\n").split("\n");
  const out = [];
  let para = [];
  const flush = () => {
    if (para.length) out.push(`<p>${inline(para.join("\n")).replace(/\n/g, "<br>")}</p>`);
    para = [];
  };
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (/^\s*```/.test(line)) {
      flush();
      const code = [];
      i++;
      while (i < lines.length && !/^\s*```\s*$/.test(lines[i])) code.push(lines[i++]);
      i++;
      out.push(`<pre><code>${esc(code.join("\n"))}</code></pre>`);
    } else if (/^\s*$/.test(line)) {
      flush();
      i++;
    } else if (/^#{1,4}\s+/.test(line)) {
      flush();
      const [, hashes, text] = line.match(/^(#{1,4})\s+(.*)$/);
      const level = Math.min(4, hashes.length + 1);
      out.push(`<h${level}>${inline(text)}</h${level}>`);
      i++;
    } else if (/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
      flush();
      out.push("<hr>");
      i++;
    } else if (ROW_RE.test(line) && i + 1 < lines.length && DIVIDER_RE.test(lines[i + 1])) {
      flush();
      const head = cells(line);
      const rows = [];
      i += 2;
      while (i < lines.length && ROW_RE.test(lines[i])) rows.push(cells(lines[i++]));
      out.push(
        `<table><thead><tr>${head.map((c) => `<th>${inline(c)}</th>`).join("")}</tr></thead><tbody>${rows
          .map((r) => `<tr>${r.map((c) => `<td>${inline(c)}</td>`).join("")}</tr>`)
          .join("")}</tbody></table>`,
      );
    } else if (LIST_RE.test(line)) {
      flush();
      const [html, next] = listHtml(lines, i);
      out.push(html);
      i = next;
    } else if (/^\s*>\s?/.test(line)) {
      flush();
      const quote = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) quote.push(lines[i++].replace(/^\s*>\s?/, ""));
      out.push(`<blockquote>${inline(quote.join("\n")).replace(/\n/g, "<br>")}</blockquote>`);
    } else {
      para.push(line);
      i++;
    }
  }
  flush();
  return out.join("");
}

// ================================================================================================
// Views
// ================================================================================================

const VIEWS = ["chat", "servers", "runs", "terminal", "recordings", "security"];
const VIEW_TITLES = { servers: "Servers", runs: "Runs", terminal: "Terminal", recordings: "Recordings", security: "Security" };

/** Where a view is in the address bar, so Back and links work: #/chat/<id>, #/runs/<id>, #/servers, … */
function routeFor(name) {
  if (name === "chat") return state.convId ? `chat/${encodeURIComponent(state.convId)}` : "chat";
  return actions[`${name}Route`]?.() ?? name;
}

function showView(name, { route = true } = {}) {
  if (!VIEWS.includes(name)) return;
  state.view = name;
  for (const view of VIEWS) $(`#view-${view}`).hidden = view !== name;
  for (const button of $("#views").children) button.classList.toggle("active", button.dataset.view === name);
  const inMore = name === "recordings" || name === "security";
  for (const button of $("#tabbar").children) button.classList.toggle("active", button.dataset.view === name || (inMore && button.dataset.view === "more"));
  $("#chat-controls").hidden = name !== "chat";
  setDrawer(false);
  setOptions(false);
  renderHead();
  if (route) setRoute(routeFor(name));
  emit("view", name);
}
actions.showView = showView;

for (const button of $("#views").children) button.addEventListener("click", () => showView(button.dataset.view));

// ================================================================================================
// Navigation: history, Back, drawers, sheets
// ================================================================================================

/**
 * Each view and chat gets its own history entry, so the phone's Back gesture moves around the
 * app instead of leaving it. Open drawers, panels and dialogs get one too: Back closes them first.
 */
const nav = { applying: false, overlays: [], skipPops: 0 };
const depth = () => history.state?.depth ?? 0;

function setRoute(path, { replace = false } = {}) {
  if (nav.applying) return;
  const url = `#/${path}`;
  // Leaving from inside a drawer or sheet takes over its history entry, so Back doesn't stop there.
  if (history.state?.overlay) {
    nav.overlays = nav.overlays.filter((o) => o.name !== history.state.overlay);
    replace = true;
  }
  if (location.hash === url && !replace) return;
  history[replace ? "replaceState" : "pushState"]({ depth: replace ? depth() : depth() + 1 }, "", url);
}
actions.setRoute = setRoute;

/** Go back within the app, or do `fallback` when there is nothing in the app to go back to. */
actions.back = (fallback) => (depth() > 0 ? history.back() : fallback());

function pushOverlay(name, close) {
  if (nav.overlays.some((o) => o.name === name)) return;
  nav.overlays.push({ name, close });
  history.pushState({ depth: depth() + 1, overlay: name }, "", location.href);
}

/** An overlay was closed from the page (✕, a choice, Escape): drop its history entry. */
function popOverlay(name) {
  const index = nav.overlays.findIndex((o) => o.name === name);
  if (index === -1) return;
  nav.overlays.splice(index, 1);
  if (history.state?.overlay === name) {
    nav.skipPops++;
    history.back();
  }
}

window.addEventListener("popstate", () => {
  if (nav.skipPops) {
    nav.skipPops--;
    return;
  }
  const top = nav.overlays.at(-1);
  if (top && history.state?.overlay !== top.name) {
    nav.overlays.pop();
    top.close();
    return;
  }
  if (!history.state?.overlay) applyRoute();
});

/** Show what the address says. */
function applyRoute() {
  const [view = "", raw = ""] = location.hash.replace(/^#\/?/, "").split("/");
  const id = decodeURIComponent(raw);
  nav.applying = true;
  try {
    if (view === "chat" && id) openConversation(id, { remember: !id.startsWith("run_") });
    else if (view === "runs" && id) actions.showRun(id);
    else if (view === "runs") {
      actions.closeRun?.();
      showView("runs");
    } else if (view === "recordings" && id) actions.showRecording?.(id, { picked: true });
    else if (view === "recordings") {
      actions.closeRecording?.();
      showView("recordings");
    } else if (VIEWS.includes(view)) showView(view);
    else return false;
    return true;
  } finally {
    nav.applying = false;
  }
}

// Every dialog: on phones it is a sheet, and Back closes it.
for (const dialog of document.querySelectorAll("dialog")) {
  new MutationObserver(() => {
    if (dialog.open) pushOverlay(dialog.id, () => dialog.close());
  }).observe(dialog, { attributes: true, attributeFilter: ["open"] });
  dialog.addEventListener("close", () => popOverlay(dialog.id));
}

// ---- the drawer (servers and chats) and the chat options panel, on phones --------------------------

function setDrawer(open) {
  const app = $("#app");
  if (app.classList.contains("side-open") === open) return;
  app.classList.toggle("side-open", open);
  updateScrim();
  if (open && narrow.matches) pushOverlay("drawer", () => setDrawer(false));
  else popOverlay("drawer");
}
actions.setDrawer = setDrawer;

function setOptions(open) {
  const app = $("#app");
  if (app.classList.contains("options-open") === open) return;
  app.classList.toggle("options-open", open);
  $("#options-open").setAttribute("aria-expanded", String(open));
  updateScrim();
  if (open) pushOverlay("options", () => setOptions(false));
  else popOverlay("options");
}

function updateScrim() {
  const app = $("#app");
  $("#scrim").hidden = !narrow.matches || !(app.classList.contains("side-open") || app.classList.contains("options-open"));
}
narrow.addEventListener("change", () => {
  if (!narrow.matches) {
    setDrawer(false);
    setOptions(false);
  }
  updateScrim();
});

$("#scrim").addEventListener("click", () => {
  setDrawer(false);
  setOptions(false);
});
$("#options-open").addEventListener("click", () => setOptions(!$("#app").classList.contains("options-open")));

/** The phone header: the chat's title or the view's name, and which chat modes are on. */
function renderHead() {
  $("#head-title").textContent = state.view === "chat" ? $("#chat-title").textContent : VIEW_TITLES[state.view] ?? "";
  $("#options-open").hidden = state.view !== "chat" || state.convMeta?.kind === "run";
  const modes = [state.planMode && "Plan", state.approvalMode === "ask" && "Ask", state.allowReboot && "Reboots"].filter(Boolean);
  $("#options-modes").textContent = modes.join(" · ");
}

// ---- bottom tabs and the More sheet, on phones -------------------------------------------------------

for (const button of $("#tabbar").children) {
  button.addEventListener("click", () => {
    const view = button.dataset.view;
    if (view === "more") return openMore();
    if (view === state.view) emit("view-reset", view); // tapping the current tab goes back to its top
    showView(view);
  });
}

function openMore() {
  const sheet = $("#more-sheet");
  const go = (fn) => () => {
    sheet.close();
    fn();
  };
  const item = (label, note, fn) => h("button", { type: "button", onclick: go(fn) }, h("strong", { text: label }), h("small", { text: note }));
  fill(
    $("#more-list"),
    item("Servers and chats", "Pick targets, test servers, switch chats", () => setDrawer(true)),
    !$('#views [data-view="recordings"]').hidden && item("Recordings", "Everything typed into and shown in each shell", () => showView("recordings")),
    !$('#views [data-view="security"]').hidden && item("Security", "Safety guard, trusted host keys, secret vault", () => showView("security")),
    item("ssh-terminal docs", "Opens in a new tab", () => window.open("http://127.0.0.1:5500/docs", "_blank", "noopener")),
  );
  $("#more-model").textContent = $("#model-line").textContent;
  sheet.showModal();
}
$("#more-sheet [data-close]").addEventListener("click", () => $("#more-sheet").close());

// On phones the tab bar gives way to the keyboard.
const TYPING = "input:not([type=checkbox]):not([type=radio]):not([type=button]), textarea, select, [contenteditable]";
document.addEventListener("focusin", (e) => document.body.classList.toggle("typing", e.target.matches?.(TYPING) ?? false));
document.addEventListener("focusout", () =>
  setTimeout(() => document.body.classList.toggle("typing", document.activeElement?.matches?.(TYPING) ?? false), 0),
);

function applyCapabilities() {
  const caps = state.overview.capabilities ?? {};
  $('#views [data-view="recordings"]').hidden = !caps.recordings;
  $('#views [data-view="security"]').hidden = !(caps.safety || caps.hostKeys || caps.secrets);
  $("#import-servers").hidden = !caps.sshConfig;
}

// ================================================================================================
// Sidebar: status, servers, connections, chats
// ================================================================================================

function setMcp(ok, message) {
  state.mcpOk = ok;
  const line = $("#mcp-status");
  line.className = `status-line ${ok ? "ok" : "bad"}`;
  const version = state.status?.mcp?.server?.version;
  $(".label", line).textContent = ok ? `ssh-terminal connected${version ? ` · v${version}` : ""}` : "ssh-terminal unreachable";
  const err = $("#mcp-error");
  err.hidden = ok;
  if (!ok) err.textContent = message;
  $("#mcp-get").hidden = ok;
}

async function refreshStatus() {
  try {
    state.status = await api("GET", "/api/status");
    setMcp(state.status.mcp.ok, state.status.mcp.error);
    $("#model-line").textContent = `${state.status.claude.model} · ${state.status.claude.effort} effort`;
  } catch (err) {
    setMcp(false, `The app server is not responding. ${err.message}`);
  }
}

/**
 * The saved servers and groups. This can be a large document, so the server is told which
 * version the client already has and answers "same" when nothing changed.
 * Returns true when the list changed.
 */
async function refreshServers({ force = false } = {}) {
  const query = force ? "?fresh=1" : state.serversHash ? `?hash=${encodeURIComponent(state.serversHash)}` : "";
  const data = await api("GET", `/api/servers${query}`);
  state.testing = data.testing ?? 0;
  if (data.same || data.hash === state.serversHash) return false;
  state.serversHash = data.hash;
  Object.assign(state.overview, { capabilities: data.capabilities, hosts: data.hosts, groups: data.groups, hostsFile: data.hostsFile });
  state.hostsByName = new Map(data.hosts.map((host) => [host.name, host]));

  // Forget targets that no longer exist.
  let pruned = false;
  for (const name of state.targets) if (!state.hostsByName.has(name)) pruned = state.targets.delete(name) || pruned;
  const groupNames = new Set(data.groups.map((g) => g.name));
  for (const name of state.targetGroups) if (!groupNames.has(name)) pruned = state.targetGroups.delete(name) || pruned;
  if (pruned) saveTargets();
  return true;
}

/** What is open right now: connections, shells, forwards. */
async function refreshLive() {
  const live = await api("GET", "/api/live");
  Object.assign(state.overview, live);
  for (const c of live.connections) state.labels.set(c.id, c.profile ?? c.label ?? c.host);
  for (const s of live.sessions) if (state.labels.has(s.connectionId)) state.labels.set(s.id, state.labels.get(s.connectionId));
}

/** Refresh after something changed (or on a timer, with { force: false }). */
async function refreshOverview({ force = true, servers = true } = {}) {
  try {
    await Promise.all([servers ? refreshServers({ force }) : null, refreshLive()]);
    if (!state.mcpOk) setMcp(true);
  } catch (err) {
    setMcp(false, err.message);
    return;
  }
  applyCapabilities();
  renderSidebar();
  emit("overview", state.overview);
}
actions.refreshOverview = refreshOverview;

const SIDEBAR_SERVERS = 12; // more servers than this and the sidebar shows groups, not every server
const SIDEBAR_GROUPS = 40; // cap the group rows so hundreds of groups can't fill the panel
const SIDEBAR_MATCHES = 25; // when searching, how many matching servers to show in the panel
const SIDEBAR_CONNECTIONS = 12;

/** Does a server match a sidebar search term? Mirrors the directory's search fields. */
function hostMatches(host, q) {
  return (
    host.name.toLowerCase().includes(q) ||
    (host.host ?? "").toLowerCase().includes(q) ||
    (host.username ?? "").toLowerCase().includes(q) ||
    (host.description ?? "").toLowerCase().includes(q) ||
    (host.groups ?? []).some((g) => g.toLowerCase().includes(q)) ||
    (host.tags ?? []).some((t) => t.toLowerCase().includes(q))
  );
}

function renderSidebar({ force = false } = {}) {
  const { hosts, groups, connections, sessions, forwards } = state.overview;
  const query = (state.sideSearch ?? "").trim();
  const sig = JSON.stringify([state.serversHash, query, connections, sessions.map((s) => [s.id, s.connectionId, s.label]), forwards, [...state.targets], [...state.targetGroups], [...state.tests], state.confirmRemove]);
  if (!force && sig === state.overviewSig) return;
  state.overviewSig = sig;

  const connected = new Set(connections.map((c) => c.profile).filter(Boolean));
  const many = hosts.length > SIDEBAR_SERVERS;
  const q = many ? query.toLowerCase() : ""; // the search box only exists for large fleets
  $("#servers-h").textContent = many ? `Servers · ${hosts.length.toLocaleString()}` : "Servers";

  // The search box appears once the full list is too long to scan by eye.
  $("#side-search").hidden = !many;

  // Groups: how you pick what to work on at scale. Filter by the search term, and cap the rows.
  const groupMatches = q ? groups.filter((g) => g.name.toLowerCase().includes(q)) : groups;
  const groupsShown = groupMatches.slice(0, SIDEBAR_GROUPS);
  fill(
    $("#group-list"),
    ...groupsShown.map(groupRow),
    groupMatches.length > groupsShown.length &&
      h("li", { class: "row more" }, h("button", { class: "link-btn grow", type: "button", onclick: () => actions.showServers({ query }) }, `…and ${(groupMatches.length - groupsShown.length).toLocaleString()} more groups`)),
  );

  // Servers. Searching shows matches from the whole fleet; otherwise a small setup shows every
  // server and a large one shows only the servers already in play (targeted, connected or tested).
  let shown;
  let matchCount = 0;
  if (q) {
    const matches = hosts.filter((host) => hostMatches(host, q));
    matchCount = matches.length;
    shown = matches.slice(0, SIDEBAR_MATCHES);
  } else if (many) {
    shown = hosts.filter((host) => state.targets.has(host.name) || connected.has(host.name) || state.tests.has(host.name)).slice(0, SIDEBAR_SERVERS);
  } else {
    shown = hosts;
  }
  $("#server-list").replaceChildren(...shown.map((host) => serverCard(host, connected.has(host.name))));

  const browse = $("#browse-servers");
  const searchEmpty = $("#side-search-empty");
  if (q) {
    searchEmpty.hidden = matchCount > 0;
    searchEmpty.textContent = `No servers match “${query}”.`;
    browse.hidden = matchCount <= shown.length;
    browse.textContent = `Show all ${matchCount.toLocaleString()} matches`;
  } else {
    searchEmpty.hidden = true;
    browse.hidden = !many;
    browse.textContent = `Browse all ${hosts.length.toLocaleString()} servers`;
  }
  $("#server-empty").hidden = hosts.length > 0 || state.mcpOk === false;

  $("#conn-section").hidden = connections.length === 0;
  $("#conns-h").textContent = connections.length > SIDEBAR_CONNECTIONS ? `Open connections · ${connections.length}` : "Open connections";
  fill(
    $("#conn-list"),
    connections.slice(0, SIDEBAR_CONNECTIONS).map(connectionCard),
    connections.length > SIDEBAR_CONNECTIONS && h("li", { class: "hint", text: `…and ${connections.length - SIDEBAR_CONNECTIONS} more` }),
  );

  renderTargets();
  renderTail();
}
actions.renderSidebar = renderSidebar;

function groupRow(group) {
  const selected = state.targetGroups.has(group.name);
  return h(
    "li",
    { class: `row group${selected ? " active" : ""}`, title: group.description || `Group ${group.name}` },
    h("input", { type: "checkbox", checked: selected, title: "Target this whole group", "aria-label": `Target group ${group.name}`, onchange: (e) => toggleGroupTarget(group.name, e.target.checked) }),
    h("button", { class: "link-btn grow", type: "button", title: "Show this group's servers", onclick: () => actions.showServers({ group: group.name }) }, group.name),
    h("span", { class: "sub", text: group.count.toLocaleString() }),
  );
}

function toggleGroupTarget(name, on) {
  if (on) state.targetGroups.add(name);
  else state.targetGroups.delete(name);
  saveTargets();
  renderSidebar();
  emit("targets");
}
actions.toggleGroupTarget = toggleGroupTarget;

function serverCard(host, isConnected) {
  const selected = state.targets.has(host.name);
  // What just happened in this browser wins; otherwise the last test the app remembers.
  const saved = host.test;
  const test =
    state.tests.get(host.name) ??
    (saved?.busy
      ? { kind: "busy", text: "Testing…" }
      : saved?.ok === false
        ? { kind: "bad", text: saved.error, hostKey: saved.hostKey, retry: "test" }
        : saved?.ok
          ? { kind: "ok", text: `Reachable ${fmtAgo(saved.at)}${saved.info ? ` · ${saved.info}` : ""}` }
          : null);
  const confirming = state.confirmRemove === host.name;

  const actionRow = confirming
    ? [
        h("span", { class: "hint", text: "Remove this server?" }),
        h("button", { class: "link-btn danger", type: "button", onclick: () => removeHost(host.name) }, "Remove"),
        h("button", { class: "link-btn", type: "button", onclick: () => setConfirmRemove(null) }, "Keep"),
      ]
    : [
        h("button", { class: "link-btn", type: "button", disabled: test?.kind === "busy", onclick: () => testHost(host.name) }, "Test"),
        h("button", { class: "link-btn", type: "button", disabled: test?.kind === "busy", title: "Open a shell in the Terminal", onclick: () => shellOn(host.name) }, "Shell"),
        h("button", { class: "link-btn", type: "button", onclick: () => openServerDialog(host) }, "Edit"),
        h("button", { class: "link-btn danger", type: "button", onclick: () => setConfirmRemove(host.name) }, "Remove"),
      ];

  let result = null;
  if (test?.hostKey) {
    const changed = test.hostKey.kind === "changed";
    result = h(
      "div",
      { class: "server-result bad" },
      h("div", {
        text: changed
          ? "Warning: this server's host key has changed. That is normal after a rebuild or reinstall; otherwise something may be intercepting the connection."
          : "This server's host key is not trusted yet. Check that the fingerprint matches the server's.",
      }),
      h("code", { class: "fingerprint", text: `SHA256:${test.hostKey.fingerprint}` }),
      h(
        "button",
        { class: "btn small", type: "button", onclick: () => (test.retry === "shell" ? shellOn(host.name, test.hostKey.fingerprint) : testHost(host.name, test.hostKey.fingerprint)) },
        changed ? "Trust the new key and retry" : "Trust this key and retry",
      ),
    );
  } else if (test) {
    result = h("div", { class: `server-result ${test.kind}`, text: test.text });
  }

  const via = host.jumpHost ? ` · via ${host.jumpHost.split(",").join(" → ")}` : "";
  return h(
    "li",
    { class: `server${selected ? " selected" : ""}` },
    h(
      "label",
      { class: "server-main", title: "Select as a target for your next message" },
      h("input", { type: "checkbox", checked: selected, onchange: (e) => toggleTarget(host.name, e.target.checked) }),
      h(
        "div",
        { class: "server-info" },
        h("div", { class: "server-name" }, h("span", { text: host.name }), isConnected && h("span", { class: "badge live", text: "connected" })),
        h("div", { class: "server-addr", text: `${host.username}@${host.host}${host.port && host.port !== 22 ? `:${host.port}` : ""} · ${authLabel(host)}${via}` }),
        host.description && h("div", { class: "server-note", text: host.description }),
      ),
    ),
    result,
    h("div", { class: "server-actions" }, actionRow),
  );
}

function describeForward(f) {
  const bind = `${f.bindHost ?? "127.0.0.1"}:${f.bindPort}`;
  if (f.type === "dynamic") return `SOCKS proxy on ${bind}`;
  if (f.type === "remote") return `server:${f.bindPort} → ${f.target ?? "this computer"}`;
  return `${bind} → ${f.target ?? ""}`;
}

function connectionCard(c) {
  const caps = state.overview.capabilities ?? {};
  const shells = state.overview.sessions.filter((s) => s.connectionId === c.id);
  const forwards = state.overview.forwards.filter((f) => f.connectionId === c.id);
  const details = [
    `${c.username}@${c.host}:${c.port}`,
    c.hostFingerprint && `host key SHA256:${c.hostFingerprint}`,
    c.reconnectCount ? `reconnected ${c.reconnectCount}×` : null,
    c.id,
  ].filter(Boolean);
  return h(
    "li",
    { class: "server conn" },
    h(
      "div",
      { class: "conn-head", title: details.join("\n") },
      h("span", { class: `dot ${c.ready === false ? "bad" : "ok"}` }),
      h("span", { class: "grow", text: c.profile ?? c.label ?? c.host }),
      h("span", { class: "sub", text: `${c.username}@${c.host}` }),
    ),
    (shells.length > 0 || forwards.length > 0) &&
      h(
        "ul",
        { class: "conn-items" },
        shells.map((s) =>
          h(
            "li",
            null,
            h("button", { class: "link-btn grow", type: "button", title: "Open in the Terminal", onclick: () => actions.openTerminal(s.id) }, `shell ${s.label ? `“${s.label}”` : s.id}`),
          ),
        ),
        forwards.map((f) =>
          h(
            "li",
            { title: `${f.type} forward ${f.id}` },
            h("span", { class: "grow mono", text: describeForward(f) }),
            h("button", { class: "icon-btn", type: "button", title: "Stop forwarding", "aria-label": "Stop forwarding", onclick: () => closeForward(f) }, "✕"),
          ),
        ),
      ),
    h(
      "div",
      { class: "server-actions" },
      h("button", { class: "link-btn", type: "button", title: "Open a shell in the Terminal", onclick: () => actions.openShell({ connectionId: c.id }).catch(() => {}) }, "Shell"),
      caps.forwards && h("button", { class: "link-btn", type: "button", onclick: () => actions.openForwardDialog(c) }, "Forward"),
      caps.reconnect && h("button", { class: "link-btn", type: "button", title: "Drop and reopen the SSH connection. Open shells are not restored.", onclick: () => reconnect(c.id) }, "Reconnect"),
      confirmButton("Disconnect", "Really disconnect?", () => disconnect(c.id)),
      caps.reboot && confirmButton("Reboot", "Reboot the server now?", () => reboot(c)),
    ),
  );
}

async function reboot(connection) {
  const name = connection.profile;
  try {
    await api("POST", `/api/connections/${encodeURIComponent(connection.id)}/reboot`);
    if (name) state.tests.set(name, { kind: "busy", text: "Reboot requested. The server will drop its connections; use Test to see when it is back." });
  } catch (err) {
    if (name) state.tests.set(name, { kind: "bad", text: `Reboot failed: ${err.message}` });
  }
  await refreshOverview();
  renderSidebar({ force: true });
}

function toggleTarget(name, on) {
  if (on) state.targets.add(name);
  else state.targets.delete(name);
  saveTargets();
  renderSidebar();
  emit("targets");
}
actions.toggleTarget = toggleTarget;
actions.testHost = (name, fingerprint) => testHost(name, fingerprint);
actions.shellOn = (name) => shellOn(name);
actions.editHost = (host) => openServerDialog(host);

function setConfirmRemove(name) {
  state.confirmRemove = name;
  renderSidebar();
}

async function removeHost(name) {
  state.confirmRemove = null;
  try {
    await api("DELETE", `/api/hosts/${encodeURIComponent(name)}`);
    state.tests.delete(name);
  } catch (err) {
    state.tests.set(name, { kind: "bad", text: err.message });
  }
  await refreshOverview();
  renderSidebar({ force: true });
}

async function testHost(name, acceptHostFingerprint) {
  state.tests.set(name, { kind: "busy", text: "Connecting…" });
  renderSidebar();
  try {
    const result = await api("POST", `/api/hosts/${encodeURIComponent(name)}/test`, acceptHostFingerprint ? { acceptHostFingerprint } : undefined);
    state.tests.set(
      name,
      result.ok
        ? { kind: "ok", text: `Connected in ${result.ms} ms${result.info ? ` · ${result.info}` : ""}` }
        : { kind: "bad", text: result.error || "Connection failed.", hostKey: result.hostKey, retry: "test" },
    );
  } catch (err) {
    state.tests.set(name, { kind: "bad", text: err.message });
  }
  renderSidebar();
}

/** Open a shell on a saved server and show it in the Terminal view. */
async function shellOn(name, acceptHostFingerprint) {
  state.tests.set(name, { kind: "busy", text: "Opening a shell…" });
  renderSidebar();
  try {
    await actions.openShell({ profile: name, acceptHostFingerprint });
    state.tests.delete(name);
  } catch (err) {
    state.tests.set(name, { kind: "bad", text: err.message, hostKey: err.data?.hostKey, retry: "shell" });
  }
  renderSidebar();
}

async function disconnect(id) {
  await api("DELETE", `/api/connections/${encodeURIComponent(id)}`).catch(() => {});
  refreshOverview();
}

async function reconnect(id) {
  await api("POST", `/api/connections/${encodeURIComponent(id)}/reconnect`).catch(() => {});
  refreshOverview();
}

async function closeForward(forward) {
  await api("DELETE", `/api/connections/${encodeURIComponent(forward.connectionId)}/forwards/${encodeURIComponent(forward.id)}`).catch(() => {});
  refreshOverview();
}

const TARGET_CHIPS = 8;

function renderTargets() {
  const box = $("#targets");
  const runButton = $("#run-each");
  if (state.convMeta?.kind === "run") {
    // One server's share of a run: the conversation is about that server whatever is ticked.
    box.replaceChildren(h("span", { text: `This conversation is with the agent for ${state.convMeta.target}. What you send goes to it alone.` }));
    runButton.hidden = true;
    return;
  }
  const servers = [...state.targets];
  const groups = state.overview.groups.filter((g) => state.targetGroups.has(g.name));
  const total = targetedServers().length;
  runButton.hidden = total < 2;
  runButton.textContent = `Run on each of ${total.toLocaleString()}…`;
  if (servers.length === 0 && groups.length === 0) {
    box.replaceChildren(
      h("span", {
        text: state.overview.hosts.length
          ? "No target selected. Tick servers or groups in the sidebar, or name them in your message."
          : "Add a server in the sidebar to get started.",
      }),
    );
    return;
  }
  const chip = (label, title, remove) => h("span", { class: "chip", title }, label, h("button", { type: "button", "aria-label": `Remove ${label} from targets`, onclick: remove }, "✕"));
  fill(
    box,
    h("span", { text: "Targets:" }),
    groups.map((g) => chip(`${g.name} · ${g.count.toLocaleString()}`, `Group ${g.name}`, () => toggleGroupTarget(g.name, false))),
    servers.slice(0, TARGET_CHIPS).map((name) => chip(name, "Server", () => toggleTarget(name, false))),
    servers.length > TARGET_CHIPS && h("span", { text: `+${servers.length - TARGET_CHIPS} more` }),
    (servers.length > 1 || groups.length > 0) &&
      h(
        "button",
        {
          class: "link-btn",
          type: "button",
          onclick: () => {
            state.targets.clear();
            state.targetGroups.clear();
            saveTargets();
            renderSidebar({ force: true });
            emit("targets");
          },
        },
        "Clear",
      ),
  );
}
actions.renderTargets = renderTargets;

async function refreshConversations() {
  try {
    state.conversations = (await api("GET", "/api/conversations")).conversations;
  } catch {
    return;
  }
  renderChats();
}

function renderChats() {
  $("#chat-list").replaceChildren(
    ...state.conversations.map((c) =>
      h(
        "li",
        {
          class: `row chat${c.id === state.convId ? " active" : ""}`,
          tabindex: "0",
          onclick: () => openConversation(c.id),
          onkeydown: (e) => e.key === "Enter" && openConversation(c.id),
        },
        c.running && h("span", { class: "spinner", title: "Claude is working" }),
        h("span", { class: "grow", text: c.title }),
        h(
          "button",
          {
            class: "icon-btn",
            type: "button",
            title: "Delete chat",
            "aria-label": `Delete chat ${c.title}`,
            onclick: (e) => {
              e.stopPropagation();
              deleteConversation(c.id);
            },
          },
          "✕",
        ),
      ),
    ),
  );
}

async function newConversation() {
  const conv = await api("POST", "/api/conversations");
  await refreshConversations();
  openConversation(conv.id);
  $("#prompt").focus();
}

async function deleteConversation(id) {
  await api("DELETE", `/api/conversations/${id}`).catch(() => {});
  await refreshConversations();
  if (id !== state.convId) return;
  if (state.conversations.length) openConversation(state.conversations[0].id);
  else newConversation();
}

// ================================================================================================
// Chat stream
// ================================================================================================

function openConversation(id, { remember = true } = {}) {
  showView("chat", { route: false });
  setRoute(`chat/${encodeURIComponent(id)}`);
  if (state.convId === id && state.stream) return;
  state.stream?.close();
  state.convId = id;
  if (remember) store.set("conversation", id);
  state.convMeta = null;
  showRunBanner();
  state.items = [];
  state.nodes = [];
  state.openState = new Map();
  setRunning(false);
  rebuildFeed();
  renderChats();

  const stream = new EventSource(`/api/conversations/${id}/stream`);
  state.stream = stream;
  stream.onmessage = (msg) => {
    if (state.stream !== stream) return;
    onEvent(JSON.parse(msg.data));
  };
  stream.onerror = async () => {
    if (state.stream !== stream || stream.readyState !== EventSource.CLOSED) return; // browser will retry
    // The chat is gone: fall back to another one.
    state.stream = null;
    await refreshConversations();
    const fallback = state.conversations.find((c) => c.id !== id);
    if (fallback) openConversation(fallback.id);
    else newConversation();
  };
}
actions.openConversation = openConversation;

/** A strip above the transcript when the open conversation is one server's share of a run. */
function showRunBanner() {
  const banner = $("#chat-run-banner");
  const meta = state.convMeta;
  banner.hidden = meta?.kind !== "run";
  if (banner.hidden) return;
  fill(
    banner,
    h("span", { class: "grow" }, "Part of a run · server ", h("strong", { text: meta.target })),
    h("button", { class: "btn small", type: "button", onclick: () => actions.showRun(meta.runId) }, "Back to the run"),
  );
}

function onEvent(ev) {
  const stick = isNearBottom();
  switch (ev.ev) {
    case "snapshot":
      state.convMeta = { kind: ev.kind, runId: ev.runId, target: ev.target };
      showRunBanner();
      $("#approval-toggle").closest("label").hidden = ev.kind === "run";
      $("#reboot-toggle").closest("label").hidden = ev.kind === "run";
      $("#plan-toggle").closest("label").hidden = ev.kind === "run";
      renderTargets();
      renderHead();
      state.items = ev.items;
      state.usage = ev.usage;
      state.context = ev.context ?? 0;
      state.items.forEach(learnLabels);
      $("#chat-title").textContent = ev.title;
      renderHead();
      applyApprovalMode(ev.items.length ? ev.approvalMode : state.approvalMode);
      applyAllowReboot(ev.items.length ? ev.allowReboot : state.allowReboot);
      applyPlanMode(ev.items.length ? ev.planMode : state.planMode);
      setRunning(ev.running);
      rebuildFeed();
      renderUsage();
      scrollToBottom();
      return;
    case "add":
      state.items[ev.index] = ev.item;
      mountItem(ev.index);
      break;
    case "delta": {
      const item = state.items[ev.index];
      if (!item) break;
      item.text = (item.text ?? "") + ev.delta;
      scheduleText(ev.index);
      break;
    }
    case "live": {
      const item = state.items[ev.index];
      if (!item) break;
      item.live = (item.live ?? "") + ev.delta;
      appendLive(ev.index, ev.delta);
      break;
    }
    case "patch": {
      const item = state.items[ev.index];
      if (!item) break;
      Object.assign(item, ev.patch);
      if ("output" in ev.patch) delete item.live;
      learnLabels(item);
      remountItem(ev.index);
      break;
    }
    case "truncate":
      for (const node of state.nodes.splice(ev.length)) node?.remove();
      state.items.length = ev.length;
      break;
    case "meta":
      if (ev.title) {
        $("#chat-title").textContent = ev.title;
        renderHead();
        refreshConversations();
      }
      if (ev.approvalMode) applyApprovalMode(ev.approvalMode);
      if (typeof ev.allowReboot === "boolean") applyAllowReboot(ev.allowReboot);
      if (typeof ev.planMode === "boolean") applyPlanMode(ev.planMode);
      if (typeof ev.context === "number") state.context = ev.context;
      if (ev.usage) {
        state.usage = ev.usage;
        renderUsage();
      }
      break;
    case "state":
      setRunning(ev.running);
      refreshConversations();
      refreshOverview();
      break;
  }
  renderTail();
  if (stick) scrollToBottom();
}

const feed = $("#feed");
const feedInner = $("#feed-inner");
const tail = h("div", { class: "tail" });

const isNearBottom = () => feed.scrollHeight - feed.scrollTop - feed.clientHeight < 90;
const scrollToBottom = () => {
  feed.scrollTop = feed.scrollHeight;
};

function setRunning(running) {
  state.running = running;
  $("#send").hidden = running;
  $("#stop").hidden = !running;
}

function renderUsage() {
  const u = state.usage;
  const total = u ? u.input + u.cacheRead + u.cacheWrite : 0;
  const fmt = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(2)}M` : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));
  const context = state.context ? ` · context ${fmt(state.context)}` : "";
  $("#usage").textContent = total ? `${fmt(total)} in · ${fmt(u.output)} out${context}` : "";
  $("#usage").title =
    "Tokens used in this chat so far. Context is how much Claude is holding in mind at its last step: old command output is cleared from it, and a long chat is summarized, to keep it in check.";
}

function rebuildFeed() {
  feedInner.replaceChildren(tail);
  state.nodes = [];
  for (let i = 0; i < state.items.length; i++) mountItem(i);
  renderTail();
}

function mountItem(index) {
  const node = buildItem(index);
  state.nodes[index] = node;
  feedInner.insertBefore(node, tail);
}

function remountItem(index) {
  const old = state.nodes[index];
  const node = buildItem(index);
  state.nodes[index] = node;
  if (old?.isConnected) old.replaceWith(node);
  else feedInner.insertBefore(node, tail);
}

/** The area under the transcript: the welcome panel for an empty chat, or a "working" line. */
function renderTail() {
  if (state.items.length === 0) {
    const hasServers = state.overview.hosts.length > 0;
    const hasTarget = state.targets.size > 0;
    const keyMissing = state.status && !state.status.claude.keyConfigured;
    tail.replaceChildren(
      h(
        "div",
        { class: "welcome" },
        h("h3", { text: "What should Claude do on your servers?" }),
        h("p", { text: "Set a server up once, then ask in plain language. Claude connects over SSH, runs the commands, and shows you everything it does." }),
        h(
          "div",
          { class: "steps" },
          h("div", { class: `step${hasServers ? " done" : ""}` }, h("b", { text: hasServers ? "✓" : "1" }), h("span", { text: "Add a server in the sidebar and test the connection." })),
          h("div", { class: `step${hasTarget ? " done" : ""}` }, h("b", { text: hasTarget ? "✓" : "2" }), h("span", { text: "Tick the servers or groups this request is about." })),
          h("div", { class: "step" }, h("b", { text: "3" }), h("span", { text: "Ask: “update all packages”, “deploy github.com/acme/api behind nginx”, “why is the disk filling up?”" })),
        ),
        keyMissing && h("p", { class: "hint error", text: "No ANTHROPIC_API_KEY is set. Add it to .env and restart the app." }),
      ),
    );
    return;
  }
  renderPendingBar();
  if (!state.running) {
    tail.replaceChildren();
    return;
  }
  const waiting = state.items.filter((it) => it.type === "tool" && it.status === "awaiting_approval");
  const text = waiting.some((it) => it.name === "propose_plan") ? "Waiting for you to approve the plan…" : waiting.length ? "Waiting for your approval…" : "Claude is working…";
  if (tail.dataset.text !== text || !tail.firstChild?.classList?.contains("working")) {
    tail.replaceChildren(h("div", { class: "working" }, h("span", { class: "spinner" }), h("span", { text })));
  }
  tail.dataset.text = text;
}

/**
 * Whatever is waiting for the operator, pinned above the composer, so it can be answered without
 * scrolling to its card.
 */
function renderPendingBar() {
  const bar = $("#pending-bar");
  const pending = state.running ? state.items.flatMap((it, index) => (it.type === "tool" && it.status === "awaiting_approval" ? [[it, index]] : [])) : [];
  const sig = pending.map(([it]) => it.id).join(",");
  if (sig === (bar.dataset.sig ?? "")) return;
  bar.dataset.sig = sig;
  bar.hidden = pending.length === 0;
  if (!pending.length) {
    bar.replaceChildren();
    return;
  }
  const [item, index] = pending[0];
  const show = () => {
    state.openState.set(index, true);
    remountItem(index);
    state.nodes[index]?.scrollIntoView({ block: "center", behavior: "smooth" });
  };
  const more = pending.length > 1 && h("span", { class: "hint", text: `+${pending.length - 1} more waiting` });
  if (item.name === "propose_plan") {
    const steps = item.input?.steps?.length ?? 0;
    fill(
      bar,
      h("span", { class: "grow" }, h("strong", { text: "Claude's plan is waiting for you" }), steps ? ` · ${steps} step${steps === 1 ? "" : "s"}` : "", more && " ", more),
      h("button", { class: "btn small", type: "button", onclick: show }, "Review"),
      h("button", { class: "btn small primary", type: "button", onclick: (e) => answerApproval(item, true, e.target, "") }, "Approve plan"),
    );
    return;
  }
  const [verb, main] = item.input ? (SUMMARY[item.name]?.(item.input) ?? [item.name, ""]) : [item.name, ""];
  const where = serverOf(item);
  fill(
    bar,
    h(
      "span",
      { class: "grow" },
      h("strong", { text: item.change ? "Make this file change?" : "Waiting for your approval" }),
      where && ` · ${where}`,
      h("code", { class: "pending-what", text: `${verb} ${main ?? ""}`.trim() }),
      more,
    ),
    h("button", { class: "btn small", type: "button", onclick: show }, "Show"),
    h("button", { class: "btn small", type: "button", onclick: (e) => answerApproval(item, false, e.target) }, "Skip"),
    h("button", { class: "btn small primary", type: "button", onclick: (e) => answerApproval(item, true, e.target) }, item.change ? "Make change" : "Run it"),
  );
}

// ---- transcript items ---------------------------------------------------------------------------

function buildItem(index) {
  const item = state.items[index];
  switch (item.type) {
    case "user":
      return h(
        "div",
        { class: "msg-user" },
        item.targets?.length ? h("span", { class: "to", text: `to ${item.targets.join(", ")}` }) : null,
        item.text,
      );
    case "text": {
      const node = h("div", { class: "msg-text" });
      node.innerHTML = md(item.text ?? "");
      node.hidden = !item.text?.trim();
      return node;
    }
    case "progress":
      return h("div", { class: "msg-progress", text: (item.text ?? "").trimEnd() });
    case "notice":
      return h("div", { class: `notice ${item.level ?? "info"}`, text: item.text });
    case "tool":
      return buildTool(index, item);
    default:
      return h("div", { hidden: true });
  }
}

const dirtyText = new Set();
function scheduleText(index) {
  if (dirtyText.size === 0) {
    requestAnimationFrame(() => {
      const stick = isNearBottom();
      for (const i of dirtyText) {
        const item = state.items[i];
        const node = state.nodes[i];
        if (!item || !node) continue;
        if (item.type === "text") {
          node.innerHTML = md(item.text ?? "");
          node.hidden = !item.text?.trim();
        } else {
          node.textContent = (item.text ?? "").trimEnd();
        }
      }
      dirtyText.clear();
      if (stick) scrollToBottom();
    });
  }
  dirtyText.add(index);
}

// ---- tool cards ---------------------------------------------------------------------------------

const SUMMARY = {
  ssh_exec: (i) => ["$", i.command],
  ssh_shell_run: (i) => ["$", i.command],
  ssh_shell_write: (i) => ["type", [i.data, ...(i.keys ?? []).map((k) => `<${k}>`)].filter(Boolean).join(" ") + (i.appendEnter ? " ⏎" : "")],
  ssh_shell_wait: (i) => ["wait", i.pattern ? `for /${i.pattern}/` : "for output"],
  ssh_shell_read: () => ["read", "shell output"],
  ssh_shell_open: () => ["open", "shell"],
  ssh_shell_close: () => ["close", "shell"],
  ssh_shell_interrupt: () => ["send", "Ctrl-C"],
  ssh_shell_resize: (i) => ["resize", `shell to ${i.cols}×${i.rows}`],
  ssh_shell_list: () => ["list", "open shells"],
  ssh_shell_status: () => ["check", "shell status"],
  ssh_connect: (i) => ["connect", i.profile ?? i.sshConfigHost ?? `${i.username ?? ""}@${i.host ?? ""}`],
  ssh_reconnect: () => ["reconnect", ""],
  ssh_system_reboot: (i) => ["reboot", i.command ?? "the server"],
  ssh_disconnect: () => ["disconnect", ""],
  ssh_list_hosts: () => ["list", "saved servers"],
  ssh_list_connections: () => ["list", "connections"],
  sftp_list: (i) => ["ls", i.path],
  sftp_read: (i) => ["read", i.path],
  sftp_write: (i) => ["write", i.path],
  sftp_upload: (i) => ["upload", `${i.localPath} → ${i.remotePath}`],
  sftp_download: (i) => ["download", `${i.remotePath} → ${i.localPath}`],
  sftp_mkdir: (i) => ["mkdir", i.path],
  sftp_remove: (i) => ["rm", `${i.recursive ? "-r " : ""}${i.path}`],
  ssh_hostkey_accept: (i) => ["trust host key", `${i.host}${i.port ? `:${i.port}` : ""} SHA256:${i.fingerprintSha256}`],
  ssh_hostkey_list: () => ["list", "trusted host keys"],
  ssh_hostkey_lookup: (i) => ["look up host key", `${i.host}${i.port ? `:${i.port}` : ""}`],
  ssh_safety_get: () => ["check", "safety guard settings"],
  ssh_recording_list: () => ["list", "shell recordings"],
  ssh_recording_read: (i) => ["read", `recording of ${i.sessionId}`],
  edit_file: (i) => [i.content !== undefined && !i.edits ? "write" : "edit", i.path],
  server_notes: (i) => [{ read: "read notes", add: "remember", replace: "rewrite notes" }[i.action] ?? "notes", i.action === "add" ? (i.text ?? "").split("\n")[0] : ""],
  propose_plan: (i) => ["plan", Array.isArray(i.steps) ? `${i.steps.length} step${i.steps.length === 1 ? "" : "s"}` : ""],
  report_outcome: (i) => [i.status ?? "outcome", i.summary ?? ""],
};

/** Input fields already shown in the title or not worth a detail line. */
const QUIET_INPUT = new Set(["connectionId", "sessionId", "command", "content", "data", "keys", "appendEnter", "path", "profile", "localPath", "remotePath", "pattern", "recursive", "edits", "server", "action", "text", "summary", "steps", "rollback", "verification", "status"]);

const STATE_GLYPH = { done: "✓", error: "✕", denied: "⊘", cancelled: "–", awaiting_approval: "?" };

function parseOutput(item) {
  if (typeof item.output !== "string") return null;
  try {
    const doc = JSON.parse(item.output);
    return doc && typeof doc === "object" ? doc : null;
  } catch {
    return null;
  }
}

/** Remember which server a connection or shell id belongs to, so tool cards can name it. */
function learnLabels(item) {
  if (item.type !== "tool") return;
  const doc = parseOutput(item);
  if (!doc) return;
  const conn = doc.connection;
  if (conn?.id) state.labels.set(conn.id, conn.profile ?? conn.label ?? conn.host);
  const session = doc.session;
  if (session?.id && state.labels.has(session.connectionId)) state.labels.set(session.id, state.labels.get(session.connectionId));
}

function serverOf(item) {
  const input = item.input ?? {};
  if (item.name === "server_notes") return input.server ?? null;
  return input.profile ?? item.change?.server ?? state.labels.get(input.connectionId) ?? state.labels.get(input.sessionId) ?? null;
}

function defaultOpen(item) {
  if (item.name === "propose_plan") return true; // the plan is the point of the card
  return item.status === "running" || item.status === "awaiting_approval" || item.status === "error" || item.status === "denied";
}

function buildTool(index, item) {
  const open = state.openState.get(index) ?? defaultOpen(item);
  const busy = item.status === "preparing" || item.status === "running";
  const doc = parseOutput(item);
  const exitCode = doc && Number.isInteger(doc.code) ? doc.code : null;
  const failed = item.status === "error" || item.status === "denied" || (exitCode !== null && exitCode !== 0);

  const [verb, main] = item.input ? (SUMMARY[item.name]?.(item.input) ?? [item.name, ""]) : [item.name, "…"];
  const server = serverOf(item);

  const meta = [];
  if (server) meta.push(h("span", { class: "badge", text: server }));
  if (item.input?.confirm === true) meta.push(h("span", { class: "badge", style: "color: var(--warn)", text: "guard override" }));
  if (item.input?.sudo === true) meta.push(h("span", { class: "badge", text: "sudo" }));
  if (item.change) {
    meta.push(h("span", { class: "badge diffstat" }, h("span", { class: "plus", text: `+${item.change.added}` }), " ", h("span", { class: "minus", text: `−${item.change.removed}` })));
    if (item.change.status === "undone") meta.push(h("span", { class: "badge", text: "undone" }));
  }
  if (exitCode !== null && exitCode !== 0) meta.push(h("span", { class: "badge", style: "color: var(--err)", text: `exit ${exitCode}` }));
  if (doc?.timedOut || doc?.reason === "timeout") meta.push(h("span", { class: "badge", style: "color: var(--warn)", text: "timed out" }));
  if (item.status === "running" && item.startedAt) meta.push(h("span", { "data-started": item.startedAt, text: fmtDuration(Date.now() - item.startedAt) }));
  else if (item.startedAt && item.endedAt) meta.push(h("span", { text: fmtDuration(item.endedAt - item.startedAt) }));

  const head = h(
    "button",
    {
      class: "tool-head",
      type: "button",
      "aria-expanded": String(open),
      onclick: () => {
        state.openState.set(index, !node.classList.contains("open"));
        remountItem(index);
      },
    },
    h("span", { class: `tool-state ${item.status}` }, busy ? h("span", { class: "spinner" }) : (STATE_GLYPH[item.status] ?? "")),
    h("span", { class: "tool-title" }, h("span", { class: "verb", text: `${verb} ` }), main ?? ""),
    h("span", { class: "tool-meta" }, meta),
    h("span", { class: "chev", text: "▶" }),
  );

  const body = h("div", { class: "tool-body" });
  if (open) fillToolBody(body, item, doc);

  const node = h(
    "div",
    { class: `tool${open ? " open" : ""}${item.status === "awaiting_approval" ? " awaiting" : ""}${failed ? " failed" : ""}` },
    head,
    body,
  );
  return node;
}

function fillToolBody(body, item, doc) {
  const input = item.input ?? {};

  if (item.name === "propose_plan") {
    fillPlanBody(body, item);
    return;
  }

  if (item.status === "awaiting_approval") {
    const where = serverOf(item);
    body.append(
      h(
        "div",
        { class: "approval" },
        h("span", { text: item.approvalReason ?? `Claude wants to run this${where ? ` on ${where}` : ""}.` }),
        h("button", { class: "btn small primary", type: "button", onclick: (e) => answerApproval(item, true, e.target) }, item.change ? "Make this change" : "Run it"),
        h("button", { class: "btn small", type: "button", onclick: (e) => answerApproval(item, false, e.target) }, "Skip"),
      ),
    );
  }

  if (item.change) body.append(changeSection(item));
  if (item.changeNote) body.append(h("div", { class: "tool-detail", text: item.changeNote }));

  if (typeof input.content === "string" && !item.change) {
    const lines = input.content.split("\n").length;
    body.append(h("details", { class: "tool-file", open: item.status === "awaiting_approval" }, h("summary", { text: `File content, ${lines} line${lines === 1 ? "" : "s"}` }), h("pre", { class: "term", text: input.content })));
  }

  const details = Object.entries(input)
    .filter(([key]) => !QUIET_INPUT.has(key))
    .map(([key, value]) => h("span", null, `${key}: `, h("code", { text: typeof value === "string" ? value : JSON.stringify(value) })));
  if (input.sessionId && state.overview.sessions.some((s) => s.id === input.sessionId)) {
    details.push(h("button", { class: "link-btn", type: "button", onclick: () => actions.openTerminal(input.sessionId) }, "Watch this shell in the Terminal"));
  }
  if (details.length) body.append(h("div", { class: "tool-detail" }, details));

  if (item.status === "running") {
    body.append(h("pre", { class: "term", "data-live": true, text: item.live ?? "" }));
    return;
  }
  if (item.status === "preparing" || item.status === "awaiting_approval") return;

  const term = h("pre", { class: "term" });
  if (!doc) {
    term.textContent = item.output ?? "";
  } else if (typeof doc.stdout === "string" || typeof doc.stderr === "string") {
    if (doc.stdout) term.append(doc.stdout);
    if (doc.stderr) term.append(h("span", { class: "stderr", text: doc.stderr }));
  } else if (typeof doc.output === "string") {
    term.append(doc.output);
    if (doc.reason === "timeout") term.append(h("span", { class: "dim", text: "\n[wait timed out; the command may still be running]" }));
  } else if (typeof doc.greeting?.output === "string") {
    term.append(doc.greeting.output);
  } else if (typeof doc.content === "string") {
    term.append(doc.content);
  } else if ((item.name === "ssh_connect" || item.name === "ssh_reconnect") && doc.connection) {
    const c = doc.connection;
    term.append(h("span", { class: "dim", text: `Connected to ${c.username}@${c.host}:${c.port} (${c.id}).${c.hostFingerprint ? `\nHost key SHA256:${c.hostFingerprint}` : ""}` }));
  } else if (doc.disconnected) {
    term.append(h("span", { class: "dim", text: "Disconnected." }));
  } else if (item.name === "ssh_shell_close" && doc.session) {
    term.append(h("span", { class: "dim", text: "Shell closed." }));
  } else if (typeof doc.bytesWritten === "number") {
    term.append(h("span", { class: "dim", text: `Sent ${doc.bytesWritten} bytes to the shell.` }));
  } else {
    term.append(h("span", { class: "dim", text: JSON.stringify(doc, null, 2) }));
  }
  body.append(term);
}

function appendLive(index, delta) {
  const term = state.nodes[index]?.querySelector("[data-live]");
  if (!term) return;
  const stick = term.scrollHeight - term.scrollTop - term.clientHeight < 40;
  term.append(delta);
  if (stick) term.scrollTop = term.scrollHeight;
}

async function answerApproval(item, approve, button, note) {
  for (const b of button.closest(".approval, .pending-bar").querySelectorAll("button, textarea")) b.disabled = true;
  try {
    await api("POST", `/api/conversations/${state.convId}/approvals/${encodeURIComponent(item.id)}`, { approve, note });
  } catch {
    // The stream will show the real state.
  }
}

// ---- plans ------------------------------------------------------------------------------------------

function fillPlanBody(body, item) {
  const plan = item.input ?? {};
  body.append(
    h(
      "div",
      { class: "plan" },
      plan.summary && h("p", { class: "plan-summary", text: plan.summary }),
      Array.isArray(plan.steps) &&
        h(
          "ol",
          null,
          plan.steps.map((step) =>
            h(
              "li",
              null,
              step.server && h("span", { class: "badge", text: step.server }),
              step.server && " ",
              step.action ?? "",
              step.risk && step.risk !== "low" && h("span", { class: `risk ${step.risk}`, text: `${step.risk} risk` }),
            ),
          ),
        ),
      plan.verification && h("p", null, h("strong", { text: "How it will be checked: " }), plan.verification),
      plan.rollback && h("p", null, h("strong", { text: "If it goes wrong: " }), plan.rollback),
    ),
  );
  if (item.status === "awaiting_approval") {
    const note = h("textarea", { class: "plan-note", rows: 2, placeholder: "Note for Claude (optional): what to change, skip or watch out for", "aria-label": "Note for Claude" });
    body.append(
      h(
        "div",
        { class: "approval plan-approval" },
        h("span", { text: "Approve this plan? Claude changes nothing until you do." }),
        h("button", { class: "btn small primary", type: "button", onclick: (e) => answerApproval(item, true, e.target, note.value) }, "Approve plan"),
        h("button", { class: "btn small", type: "button", onclick: (e) => answerApproval(item, false, e.target, note.value) }, "Send back"),
        note,
      ),
    );
  } else if (item.plan) {
    body.append(
      h(
        "div",
        { class: `plan-decision${item.plan.approved ? " ok" : ""}` },
        item.plan.approved ? "You approved this plan." : "You sent this plan back.",
        item.plan.note && h("span", null, " Your note: ", h("em", { text: item.plan.note })),
      ),
    );
  } else if (item.status === "cancelled") {
    body.append(h("div", { class: "plan-decision", text: "Not answered: the turn was stopped." }));
  }
}

// ---- file changes: diff and undo --------------------------------------------------------------------

const changeRecords = new Map(); // change id -> promise of the record with contents
const changeErrors = new Map(); // change id -> { message, conflict } from a failed undo

const CHANGE_STATE = {
  proposed: "Not made yet",
  applying: "Being written…",
  declined: "Not made: you skipped it",
  cancelled: "Not made",
  failed: "Failed",
  unknown: "Interrupted: it may or may not have been written",
  undone: "Undone",
};

function changeSection(item) {
  const change = item.change;
  const what = change.deleted ? "Deleted file" : change.created ? "New file" : "Changed file";
  const where = [change.path, change.server && `on ${change.server}`].filter(Boolean).join(" ");
  const status = CHANGE_STATE[change.status];
  const error = changeErrors.get(change.id);

  const actions = [];
  if (change.status === "applied" && change.canUndo) {
    actions.push(confirmButton("Undo this change", "Click again to put the old file back", () => undoChange(item, false), "btn small"));
  } else if (change.status === "applied") {
    actions.push(h("span", { class: "hint", text: "Can't be undone from here: not a saved server." }));
  }

  const diffBox = h("div", { class: "diff" }, h("div", { class: "empty", text: "Loading the diff…" }));
  if (!changeRecords.has(change.id)) changeRecords.set(change.id, api("GET", `/api/changes/${encodeURIComponent(change.id)}`));
  changeRecords
    .get(change.id)
    .then((record) => renderDiff(diffBox, record))
    .catch((err) => {
      changeRecords.delete(change.id);
      diffBox.replaceChildren(h("div", { class: "empty", text: `Could not load the diff: ${err.message}` }));
    });

  return h(
    "div",
    { class: "change" },
    h("div", { class: "change-head" }, h("span", { class: "grow" }, `${what} · `, h("code", { text: where })), status && h("span", { class: `change-state ${change.status}`, text: status }), actions),
    error &&
      h(
        "div",
        { class: "change-error" },
        h("span", { class: "grow", text: error.message }),
        error.conflict && h("button", { class: "btn small danger", type: "button", onclick: () => undoChange(item, true) }, "Undo anyway"),
      ),
    diffBox,
  );
}

const DIFF_MAX_LINES = 1500;

function renderDiff(box, record) {
  const { ops } = lineDiff(record.before, record.after);
  const groups = hunks(ops, 3);
  if (!groups.length) {
    box.replaceChildren(h("div", { class: "empty", text: "No difference in content." }));
    return;
  }
  const rows = [];
  let shown = 0;
  for (const group of groups) {
    if (shown >= DIFF_MAX_LINES) break;
    rows.push(h("div", { class: "hunk", text: record.created ? "new file" : record.deleted ? "file removed" : `line ${group.aStart}` }));
    let a = group.aStart;
    let b = group.bStart;
    for (const line of group.lines) {
      if (shown++ >= DIFF_MAX_LINES) break;
      const kind = line.op === "+" ? "add" : line.op === "-" ? "del" : "ctx";
      const number = line.op === "+" ? b : a;
      rows.push(h("div", { class: `dl ${kind}` }, h("span", { class: "ln", text: String(number) }), h("span", { class: "tx", text: `${line.op === "=" ? " " : line.op} ${line.text}` })));
      if (line.op !== "+") a++;
      if (line.op !== "-") b++;
    }
  }
  const total = groups.reduce((n, g) => n + g.lines.length, 0);
  if (total > DIFF_MAX_LINES) rows.push(h("div", { class: "more", text: `…${(total - DIFF_MAX_LINES).toLocaleString()} more lines not shown` }));
  box.replaceChildren(...rows);
}

async function undoChange(item, force) {
  const id = item.change.id;
  changeErrors.delete(id);
  try {
    await api("POST", `/api/changes/${encodeURIComponent(id)}/undo`, { force });
  } catch (err) {
    changeErrors.set(id, { message: err.message, conflict: Boolean(err.data?.conflict) });
  }
  const index = state.items.indexOf(item);
  if (index !== -1) remountItem(index); // the stream brings the new status; this shows an error
}

// Tick the elapsed time on running tool cards.
setInterval(() => {
  for (const node of document.querySelectorAll("[data-started]")) {
    node.textContent = fmtDuration(Date.now() - Number(node.dataset.started));
  }
}, 1000);

// ================================================================================================
// Composer
// ================================================================================================

const prompt = $("#prompt");

const QUICK = [
  ["Update packages", "Update all packages on the selected servers. Tell me if a reboot is needed afterwards, but don't reboot."],
  ["Health check", "Run a health check on the selected servers: uptime, load, memory, disk, failed services, pending updates, and anything else that looks off."],
  ["Deploy an app", "Deploy <repository URL or what to deploy> to the selected servers. Work out how it is meant to run, set it up as a service that survives reboots, and confirm it responds."],
  ["Security review", "Review the selected servers for basic security hygiene: SSH configuration, firewall, open ports, unattended upgrades, and users with sudo. Report findings; don't change anything yet."],
];

$("#quick").replaceChildren(
  ...QUICK.map(([label, text]) =>
    h(
      "button",
      {
        type: "button",
        onclick: () => {
          prompt.value = text;
          autosize();
          prompt.focus();
          const start = text.indexOf("<");
          if (start !== -1) prompt.setSelectionRange(start, text.indexOf(">") + 1);
        },
      },
      label,
    ),
  ),
);

function autosize() {
  prompt.style.height = "auto";
  prompt.style.height = `${Math.min(prompt.scrollHeight, 220)}px`;
  $("#quick").hidden = prompt.value.trim() !== "";
}
prompt.addEventListener("input", autosize);
prompt.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    $("#composer").requestSubmit();
  }
});

function composerError(message) {
  let node = $("#send-error");
  if (!node) {
    node = h("p", { id: "send-error", class: "hint error" });
    $("#composer").append(node);
  }
  node.textContent = message ?? "";
  node.hidden = !message;
}

$("#composer").addEventListener("submit", async (e) => {
  e.preventDefault();
  const text = prompt.value.trim();
  if (!text || state.running) return;
  composerError(null);
  $("#send").disabled = true;
  try {
    if (!state.convId) await newConversation();
    await api("POST", `/api/conversations/${state.convId}/messages`, {
      text,
      targets: [...state.targets],
      groups: [...state.targetGroups],
      approvalMode: state.approvalMode,
      allowReboot: state.allowReboot,
      planMode: state.planMode,
    });
    prompt.value = "";
    autosize();
    scrollToBottom();
  } catch (err) {
    composerError(err.message);
  } finally {
    $("#send").disabled = false;
  }
});

$("#run-each").addEventListener("click", () => {
  actions.openRunDialog({ task: prompt.value.trim(), servers: [...state.targets], groups: [...state.targetGroups] });
});
$("#browse-servers").addEventListener("click", () => actions.showServers({ query: (state.sideSearch ?? "").trim() }));

$("#side-search").addEventListener("input", (e) => {
  state.sideSearch = e.target.value;
  renderSidebar();
});

$("#stop").addEventListener("click", () => {
  api("POST", `/api/conversations/${state.convId}/stop`).catch(() => {});
});

function applyApprovalMode(mode) {
  state.approvalMode = mode === "ask" ? "ask" : "auto";
  $("#approval-toggle").checked = state.approvalMode === "ask";
  renderHead();
}

function applyAllowReboot(on) {
  state.allowReboot = Boolean(on);
  $("#reboot-toggle").checked = state.allowReboot;
  renderHead();
}

function applyPlanMode(on) {
  state.planMode = Boolean(on);
  $("#plan-toggle").checked = state.planMode;
  renderHead();
}

$("#plan-toggle").addEventListener("change", (e) => {
  state.planMode = e.target.checked;
  store.set("planMode", state.planMode);
  renderHead();
  if (state.convId) api("POST", `/api/conversations/${state.convId}/settings`, { planMode: state.planMode }).catch(() => {});
});

$("#reboot-toggle").addEventListener("change", (e) => {
  state.allowReboot = e.target.checked;
  store.set("allowReboot", state.allowReboot);
  renderHead();
  if (state.convId) api("POST", `/api/conversations/${state.convId}/settings`, { allowReboot: state.allowReboot }).catch(() => {});
});

$("#approval-toggle").addEventListener("change", (e) => {
  state.approvalMode = e.target.checked ? "ask" : "auto";
  store.set("approvalMode", state.approvalMode);
  renderHead();
  if (state.convId) api("POST", `/api/conversations/${state.convId}/settings`, { approvalMode: state.approvalMode }).catch(() => {});
});

// ================================================================================================
// Server dialog
// ================================================================================================

const dialog = $("#server-dialog");
const form = $("#server-form");

function showAuthFields() {
  const f = form.elements;
  const caps = state.overview.capabilities ?? {};
  const method = f.auth.value;
  if (method !== "password" && f.secretStore.value === "env") f.secretStore.value = "vault";
  const storeValue = caps.secrets ? f.secretStore.value : "plain";
  for (const node of form.querySelectorAll("[data-auth], [data-needs]")) {
    let show = true;
    if (node.dataset.auth) show = node.dataset.auth.split(" ").includes(method);
    if (show && node.dataset.store) show = node.dataset.store.split(" ").includes(storeValue);
    if (show && node.dataset.needs) show = Boolean(caps[node.dataset.needs]);
    node.hidden = !show;
    if (node.tagName === "OPTION") node.disabled = !show;
  }
}
for (const radio of form.querySelectorAll('input[name="auth"]')) radio.addEventListener("change", showAuthFields);
form.elements.secretStore.addEventListener("change", showAuthFields);

function openServerDialog(host = null) {
  state.editing = host;
  form.reset();
  $("#dlg-title").textContent = host ? `Edit ${host.name}` : "Add server";
  $("#dlg-error").hidden = true;

  const caps = state.overview.capabilities ?? {};
  const f = form.elements;
  f.name.readOnly = Boolean(host);
  $("#jump-options").replaceChildren(
    ...state.overview.hosts.filter((other) => other.name !== host?.name).map((other) => h("option", { value: other.name })),
  );

  const savedNote = (saved, inVault) => (inVault ? "Saved in the vault. Leave blank to keep it." : saved ? "Saved. Leave blank to keep it." : "");
  if (host) {
    f.name.value = host.name;
    f.host.value = host.host;
    f.port.value = host.port ?? 22;
    f.username.value = host.username;
    f.description.value = host.description ?? "";
    f.jumpHost.value = (host.jumpHost ?? "").split(",").join(", ");
    f.auth.value = host.hasPrivateKeyPath ? "keyPath" : host.hasPrivateKey ? "key" : host.hasPassword || host.passwordSecret || host.passwordEnv ? "password" : host.useAgent ? "agent" : "password";
    f.passwordEnv.value = host.passwordEnv ?? "";
    f.hostKeyPolicy.value = host.hostKeyPolicy ?? "";
    f.shellKind.value = host.shellKind ?? "";
  }
  const usesVault = Boolean(host?.passwordSecret || host?.passphraseSecret);
  const plainSaved = Boolean(host && !usesVault && (host.hasPassword || host.hasPassphrase));
  f.secretStore.value = host?.passwordEnv ? "env" : !caps.secrets || plainSaved ? "plain" : "vault";
  f.password.placeholder = savedNote(host?.hasPassword, host?.passwordSecret);
  f.privateKeyPath.placeholder = host?.hasPrivateKeyPath ? "Saved. Leave blank to keep it." : "~/.ssh/id_ed25519";
  f.privateKey.placeholder = host?.hasPrivateKey ? "Saved. Leave blank to keep it." : "-----BEGIN OPENSSH PRIVATE KEY-----";
  f.passphrase.placeholder = savedNote(host?.hasPassphrase, host?.passphraseSecret);
  form.querySelector("details.advanced").open = Boolean(host?.hostKeyPolicy || host?.shellKind);

  // What Claude has learned about the server, kept by this app (not in the ssh-terminal profile).
  state.notesOriginal = "";
  f.notes.value = "";
  f.notes.disabled = Boolean(host);
  if (host) {
    api("GET", `/api/notes/${encodeURIComponent(host.name)}`)
      .then((data) => {
        if (state.editing !== host) return;
        state.notesOriginal = data.text ?? "";
        f.notes.value = state.notesOriginal;
      })
      .catch(() => {})
      .finally(() => {
        if (state.editing === host) f.notes.disabled = false;
      });
  }

  showAuthFields();
  dialog.showModal();
  (host ? f.host : f.name).focus();
}

function dialogError(message) {
  const node = $("#dlg-error");
  node.textContent = message;
  node.hidden = false;
}

form.addEventListener("submit", async (e) => {
  e.preventDefault();
  const wantTest = e.submitter?.value === "test";
  const f = form.elements;
  const caps = state.overview.capabilities ?? {};
  const body = {
    name: f.name.value.trim(),
    host: f.host.value.trim(),
    port: f.port.value.trim(),
    username: f.username.value.trim(),
    auth: f.auth.value,
    secretStore: caps.secrets ? f.secretStore.value : "plain",
    password: f.password.value,
    passwordEnv: f.passwordEnv.value.trim(),
    privateKeyPath: f.privateKeyPath.value.trim(),
    privateKey: f.privateKey.value,
    passphrase: f.passphrase.value,
    jumpHost: f.jumpHost.value.trim(),
    description: f.description.value.trim(),
    hostKeyPolicy: f.hostKeyPolicy.value,
    shellKind: f.shellKind.value,
  };
  if (!body.name || !body.host || !body.username) return dialogError("Name, host and username are required.");

  const buttons = [$("#dlg-save"), $("#dlg-save-test")];
  for (const b of buttons) b.disabled = true;
  try {
    await api("POST", "/api/hosts", body);
    if (!f.notes.disabled && f.notes.value.trim() !== state.notesOriginal.trim()) {
      await api("PUT", `/api/notes/${encodeURIComponent(body.name)}`, { text: f.notes.value });
    }
    dialog.close();
    await refreshOverview();
    if (wantTest) testHost(body.name);
    else state.tests.delete(body.name);
    renderSidebar({ force: true });
  } catch (err) {
    dialogError(err.message);
  } finally {
    for (const b of buttons) b.disabled = false;
  }
});

$("#dlg-cancel").addEventListener("click", () => dialog.close());
$("#add-server").addEventListener("click", () => openServerDialog());
$("#import-servers").addEventListener("click", () => actions.openImportDialog());
$("#new-chat").addEventListener("click", () => newConversation());
$("#sidebar-open").addEventListener("click", () => setDrawer(true));
$("#sidebar-close").addEventListener("click", () => setDrawer(false));

// ================================================================================================
// Boot
// ================================================================================================

async function boot() {
  applyApprovalMode(state.approvalMode);
  applyAllowReboot(state.allowReboot);
  applyPlanMode(state.planMode);
  autosize();
  rebuildFeed();
  await Promise.all([refreshStatus(), refreshOverview(), refreshConversations()]);
  if (state.mcpOk) setMcp(true);
  renderTail();

  // A link or reload lands where the address says; otherwise on the last chat.
  nav.applying = true;
  let routed = false;
  try {
    routed = location.hash.length > 2 && applyRoute();
  } finally {
    nav.applying = false;
  }
  // A link to another view still loads the last chat behind it, ready for the Chat tab.
  if (!state.convId) {
    const view = state.view;
    const saved = store.get("conversation", null);
    const initial = state.conversations.find((c) => c.id === saved) ?? state.conversations[0];
    nav.applying = true;
    try {
      if (initial) openConversation(initial.id);
      else await newConversation();
      if (routed && view !== "chat") showView(view);
    } finally {
      nav.applying = false;
    }
  }
  history.replaceState({ depth: 0 }, "", `#/${routeFor(state.view)}`);

  // What is live changes by the second; the server list rarely does (and is checked by hash).
  let tick = 0;
  setInterval(() => {
    if (document.visibilityState !== "visible") return;
    tick++;
    const servers = state.testing > 0 || tick % 4 === 0;
    refreshOverview({ force: false, servers });
  }, 3000);
  setInterval(() => {
    if (document.visibilityState === "visible") refreshStatus();
  }, 30_000);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") refreshOverview({ force: false });
  });
}

boot();
