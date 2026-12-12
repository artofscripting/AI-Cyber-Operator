// Live terminal: attach to any open shell (including ones Claude is driving), watch it and type.

import { Terminal } from "/vendor/xterm/lib/xterm.mjs";
import { FitAddon } from "/vendor/xterm-addon-fit/lib/addon-fit.mjs";
import { $, h, api, state, actions, on, serverLabel, confirmButton, fill, store, narrow, touch } from "./core.js";

const QUICK_SERVERS = 24; // beyond this, shells are opened from the Servers view or the sidebar

/** The servers worth offering first: ticked targets, then connected ones, then the rest. */
function quickServers() {
  const { hosts, connections } = state.overview;
  const connected = new Set(connections.map((c) => c.profile));
  const rank = (host) => (state.targets.has(host.name) ? 0 : connected.has(host.name) ? 1 : 2);
  return [...hosts].sort((a, b) => rank(a) - rank(b)).slice(0, QUICK_SERVERS);
}
const moreNote = () => {
  const more = state.overview.hosts.length - QUICK_SERVERS;
  return more > 0 && h("p", { class: "hint", text: `…and ${more.toLocaleString()} more. Open a shell from any server's card, or select one in the Servers view.` });
};

const tabs = new Map(); // session id -> tab
let activeId = null;

const stage = $("#term-stage");
const tabBar = $("#term-tabs");
const emptyBox = $("#term-empty");
const foot = $("#term-foot");
const keysBar = $("#term-keys");

/** Font size of every terminal tab, adjustable from the key row. */
let fontSize = store.get("termFontSize", narrow.matches ? 12 : 13);
/** Ctrl from the key row applies to the next key typed. */
let ctrlArmed = false;

const THEME = {
  background: "#0a0b0d",
  foreground: "#d5d9de",
  cursor: "#d9714a",
  cursorAccent: "#0a0b0d",
  selectionBackground: "#35485c",
  black: "#1d2024",
  brightBlack: "#6b737c",
};

function tabTitle(tab) {
  const server = serverLabel(tab.id) ?? serverLabel(tab.connectionId) ?? "shell";
  return tab.label && tab.label !== "console" ? `${server} · ${tab.label}` : `${server} · ${tab.id.replace(/^sh_/, "")}`;
}

// ---- attaching ----------------------------------------------------------------------------------

/** Show a shell in the Terminal view, attaching to it if it is not open in a tab yet. */
function openTerminal(sessionId) {
  actions.showView("terminal");
  if (!tabs.has(sessionId)) {
    // The emulator measures its font when it opens, so its container must be visible first.
    stage.hidden = false;
    emptyBox.hidden = true;
    createTab(sessionId);
  }
  activate(sessionId);
  requestAnimationFrame(() => fitActive());
}
actions.openTerminal = openTerminal;

/** Open a new shell on a saved server (or an existing connection) and show it. Rejects on failure. */
async function openShell({ profile, connectionId, acceptHostFingerprint }) {
  const { cols, rows } = estimateSize();
  const result = await api("POST", "/api/shells", { profile, connectionId, acceptHostFingerprint, cols, rows });
  state.labels.set(result.session.id, profile ?? serverLabel(result.session.connectionId) ?? "shell");
  actions.refreshOverview();
  openTerminal(result.session.id);
  return result.session;
}
actions.openShell = openShell;

/** Columns and rows that fit the stage, for a shell that is about to be opened. */
function estimateSize() {
  const box = stage.getBoundingClientRect();
  const width = box.width || window.innerWidth - 360;
  const height = box.height || window.innerHeight - 160;
  return {
    cols: Math.max(30, Math.min(300, Math.floor((width - 24) / (fontSize * 0.604)))),
    rows: Math.max(10, Math.min(100, Math.floor((height - 16) / (fontSize * 1.31)))),
  };
}

function createTab(sessionId) {
  const pane = h("div", { class: "term-pane" });
  stage.append(pane);
  const term = new Terminal({
    fontFamily: 'ui-monospace, "Cascadia Code", "SF Mono", Menlo, Consolas, monospace',
    fontSize,
    lineHeight: 1.15,
    cursorBlink: true,
    scrollback: 10_000,
    theme: THEME,
  });
  const fit = new FitAddon();
  term.loadAddon(fit);
  term.open(pane);

  const tab = { id: sessionId, pane, term, fit, label: null, connectionId: null, closed: false, live: false, queue: "", sending: false, resizeTimer: null, stream: null };
  tabs.set(sessionId, tab);

  term.onData((data) => {
    if (ctrlArmed && data.length === 1) {
      ctrlArmed = false;
      renderKeys();
      data = ctrlKey(data);
    }
    send(tab, data);
  });
  term.onResize(({ cols, rows }) => {
    if (tab.closed || !tab.live) return;
    clearTimeout(tab.resizeTimer);
    tab.resizeTimer = setTimeout(() => api("POST", `/api/sessions/${encodeURIComponent(sessionId)}/resize`, { cols, rows }).catch(() => {}), 150);
  });

  const stream = new EventSource(`/api/sessions/${encodeURIComponent(sessionId)}/stream`);
  tab.stream = stream;
  stream.onmessage = (msg) => {
    const ev = JSON.parse(msg.data);
    if (ev.type === "snapshot") {
      tab.label = ev.session?.label ?? null;
      tab.connectionId = ev.session?.connectionId ?? null;
      tab.live = true;
      term.reset();
      term.write(ev.output);
      // Make the remote terminal match the size on screen.
      if (activeId === sessionId) fitActive(true);
      render();
    } else if (ev.type === "chunk") {
      term.write(ev.output);
    } else if (ev.type === "closed") {
      markClosed(tab, ev.message);
    }
  };
  stream.onerror = () => {
    tab.live = false;
    if (stream.readyState === EventSource.CLOSED) markClosed(tab);
    else render(); // the browser retries; a fresh snapshot follows
  };
  return tab;
}

function markClosed(tab, message) {
  if (tab.closed) return;
  tab.closed = true;
  tab.live = false;
  tab.stream?.close();
  tab.term.write(`\r\n\x1b[90m[${message && !/not found/i.test(message) ? message : "shell closed"}]\x1b[0m\r\n`);
  render();
  actions.refreshOverview();
}

function detach(sessionId) {
  const tab = tabs.get(sessionId);
  if (!tab) return;
  tab.stream?.close();
  tab.term.dispose();
  tab.pane.remove();
  tabs.delete(sessionId);
  if (activeId === sessionId) activeId = [...tabs.keys()].at(-1) ?? null;
  render();
  if (activeId) activate(activeId);
}

function activate(sessionId) {
  activeId = sessionId;
  render();
  fitActive();
  tabs.get(sessionId)?.term.focus();
}

/** Size the visible terminal to its pane; the resize handler then tells the remote side. */
function fitActive(forceRemote = false) {
  const tab = tabs.get(activeId);
  if (!tab || state.view !== "terminal") return;
  const before = `${tab.term.cols}x${tab.term.rows}`;
  try {
    tab.fit.fit();
  } catch {
    return; // pane not laid out yet
  }
  if (forceRemote && tab.live && !tab.closed && before === `${tab.term.cols}x${tab.term.rows}`) {
    api("POST", `/api/sessions/${encodeURIComponent(tab.id)}/resize`, { cols: tab.term.cols, rows: tab.term.rows }).catch(() => {});
  }
}

// ---- input --------------------------------------------------------------------------------------

/** Keystrokes are sent in order, batching whatever is typed while a request is in flight. */
function send(tab, data) {
  if (tab.closed) return;
  tab.queue += data;
  if (!tab.sending) flush(tab);
}

async function flush(tab) {
  tab.sending = true;
  while (tab.queue && !tab.closed) {
    const data = tab.queue;
    tab.queue = "";
    try {
      await api("POST", `/api/sessions/${encodeURIComponent(tab.id)}/input`, { data });
    } catch (err) {
      tab.queue = "";
      if (/not found/i.test(err.message)) markClosed(tab);
      else tab.term.write(`\r\n\x1b[31m[could not send input: ${err.message}]\x1b[0m\r\n`);
    }
  }
  tab.sending = false;
}

// ---- keys a phone keyboard lacks ---------------------------------------------------------------------

const KEYS = [
  ["Esc", "\x1b", "Escape"],
  ["Tab", "\t", "Tab"],
  ["Ctrl", "ctrl", "Ctrl (applies to the next key)"],
  ["↑", "up", "Up"],
  ["↓", "down", "Down"],
  ["←", "left", "Left"],
  ["→", "right", "Right"],
  ["^C", "\x03", "Ctrl-C"],
  ["^D", "\x04", "Ctrl-D"],
  ["|", "|", "Pipe"],
  ["~", "~", "Tilde"],
  ["/", "/", "Slash"],
  ["-", "-", "Dash"],
  null,
  ["A−", "smaller", "Smaller text"],
  ["A+", "bigger", "Larger text"],
];

/** The control character for a key: Ctrl-A is 0x01 and so on. */
function ctrlKey(data) {
  if (/^[a-z]$/i.test(data)) return String.fromCharCode(data.toUpperCase().charCodeAt(0) & 31);
  return { "[": "\x1b", " ": "\x00", "\\": "\x1c", "]": "\x1d" }[data] ?? data;
}

function pressKey(key) {
  const tab = tabs.get(activeId);
  if (!tab || tab.closed) return;
  if (key === "ctrl") {
    ctrlArmed = !ctrlArmed;
    renderKeys();
    return;
  }
  if (key === "smaller" || key === "bigger") {
    setFontSize(fontSize + (key === "bigger" ? 1 : -1));
    return;
  }
  const arrow = { up: "A", down: "B", right: "C", left: "D" }[key];
  // Full-screen programs (vim, less) switch arrows to "application" mode.
  let data = arrow ? `${tab.term.modes?.applicationCursorKeysMode ? "\x1bO" : "\x1b["}${arrow}` : key;
  if (ctrlArmed) {
    ctrlArmed = false;
    data = ctrlKey(data);
    renderKeys();
  }
  send(tab, data);
}

function setFontSize(size) {
  fontSize = Math.max(9, Math.min(22, size));
  store.set("termFontSize", fontSize);
  for (const tab of tabs.values()) tab.term.options.fontSize = fontSize;
  fitActive(true);
  render();
}

/** Shown on touch screens and phones, under the terminal. */
function renderKeys() {
  const active = tabs.get(activeId);
  keysBar.hidden = !(touch.matches || narrow.matches) || !active || active.closed;
  if (keysBar.hidden) return;
  fill(
    keysBar,
    KEYS.map((key) => {
      if (!key) return h("span", { class: "sep", "aria-hidden": "true" });
      const [label, value, name] = key;
      return h(
        "button",
        {
          type: "button",
          class: `key${value === "ctrl" && ctrlArmed ? " armed" : ""}`,
          title: name,
          "aria-label": name,
          "aria-pressed": value === "ctrl" ? String(ctrlArmed) : false,
          // Pressing a key must not take focus from the terminal, or the phone keyboard closes.
          onpointerdown: (e) => {
            e.preventDefault();
            pressKey(value);
          },
          onclick: (e) => e.detail === 0 && pressKey(value), // keyboard activation
        },
        label,
      );
    }),
  );
}
touch.addEventListener("change", () => render());
narrow.addEventListener("change", () => render());

// ---- rendering ----------------------------------------------------------------------------------

let titleSig = "";

function render() {
  for (const tab of tabs.values()) tab.pane.hidden = tab.id !== activeId;
  titleSig = [...tabs.values()].map(tabTitle).join("|");

  tabBar.replaceChildren(
    ...[...tabs.values()].map((tab) =>
      h(
        "div",
        { class: `term-tab${tab.id === activeId ? " active" : ""}${tab.closed ? " closed" : ""}`, role: "tab", "aria-selected": String(tab.id === activeId) },
        h("button", { class: "term-tab-name", type: "button", title: tab.id, onclick: () => activate(tab.id) }, tabTitle(tab)),
        h("button", { class: "icon-btn", type: "button", title: "Close this tab (the shell keeps running)", "aria-label": `Close tab ${tabTitle(tab)}`, onclick: () => detach(tab.id) }, "✕"),
      ),
    ),
  );

  const active = tabs.get(activeId);
  stage.hidden = !active;
  foot.hidden = !active;
  renderKeys();
  emptyBox.hidden = Boolean(active);
  if (active) {
    const status = $("#term-status");
    status.className = `status-line ${active.closed ? "bad" : active.live ? "ok" : ""}`;
    $(".label", status).textContent = active.closed
      ? "Shell closed"
      : `${active.live ? "Live" : "Connecting…"} · ${active.term.cols}×${active.term.rows} · ${active.id}`;
    $("#term-interrupt").disabled = active.closed;
    $("#term-close-slot").replaceChildren(
      active.closed
        ? h("button", { class: "btn small", type: "button", onclick: () => detach(active.id) }, "Close tab")
        : confirmButton("End shell", "End it? Anything running in it stops.", () => endShell(active.id), "btn small"),
    );
  } else {
    renderEmpty();
  }
}

/** Nothing attached: offer the open shells and the saved servers. */
let emptySig = null;

function renderEmpty() {
  const { sessions, hosts } = state.overview;
  const attachable = sessions.filter((s) => !tabs.has(s.id));
  // Rebuild only when the choices change, so buttons are not replaced under the pointer.
  const sig = JSON.stringify([attachable.map((s) => [s.id, s.label, serverLabel(s.id)]), state.serversHash, [...state.targets]]);
  if (sig === emptySig && emptyBox.childElementCount) return;
  emptySig = sig;
  fill(
    emptyBox,
    h("h3", { text: "Terminal" }),
    h("p", { text: "Watch and type into any shell on your servers, including the ones Claude has open." }),
    attachable.length > 0 &&
      h(
        "div",
        { class: "pick" },
        h("h4", { text: "Open shells" }),
        attachable.map((s) =>
          h("button", { class: "btn", type: "button", onclick: () => openTerminal(s.id) }, `${serverLabel(s.id) ?? serverLabel(s.connectionId) ?? "shell"} · ${s.label ?? s.id}`),
        ),
      ),
    h(
      "div",
      { class: "pick" },
      h("h4", { text: hosts.length ? "Start a new shell on" : "Add a server in the sidebar to open a shell." }),
      quickServers().map((host) => h("button", { class: "btn", type: "button", onclick: (e) => startShell(host.name, e.target) }, host.name)),
    ),
    moreNote(),
    h("p", { id: "term-empty-msg", class: "hint error" }),
  );
}

async function startShell(profile, button) {
  if (button) button.disabled = true;
  try {
    await openShell({ profile });
  } catch (err) {
    const message = err.data?.hostKey
      ? `${profile}: the server's host key is not trusted yet. Use Test on its card in the sidebar to review and trust it.`
      : `${profile}: ${err.message}`;
    const box = $("#term-empty-msg");
    if (box && !emptyBox.hidden) box.textContent = message;
    else tabs.get(activeId)?.term.write(`\r\n\x1b[31m[${message}]\x1b[0m\r\n`);
  } finally {
    if (button) button.disabled = false;
  }
}

async function endShell(sessionId) {
  await api("DELETE", `/api/sessions/${encodeURIComponent(sessionId)}`).catch(() => {});
  const tab = tabs.get(sessionId);
  if (tab) markClosed(tab);
}

// ---- the "New shell" menu -------------------------------------------------------------------------

const menu = $("#term-new-menu");
$("#term-new").addEventListener("click", (e) => {
  e.stopPropagation();
  if (!menu.hidden) {
    menu.hidden = true;
    return;
  }
  const { hosts, sessions } = state.overview;
  const attachable = sessions.filter((s) => !tabs.has(s.id));
  fill(
    menu,
    ...quickServers().map((host) => h("li", null, h("button", { type: "button", onclick: () => startShell(host.name) }, `New shell on ${host.name}`))),
    hosts.length > QUICK_SERVERS && h("li", { class: "hint", text: `${(hosts.length - QUICK_SERVERS).toLocaleString()} more in the Servers view` }),
    ...attachable.map((s) =>
      h("li", null, h("button", { type: "button", onclick: () => openTerminal(s.id) }, `Attach to ${serverLabel(s.id) ?? "shell"} · ${s.label ?? s.id}`)),
    ),
    hosts.length + attachable.length === 0 && h("li", { class: "hint", text: "No servers yet." }),
  );
  menu.hidden = false;
});
document.addEventListener("click", () => {
  menu.hidden = true;
});

$("#term-interrupt").addEventListener("click", () => {
  const tab = tabs.get(activeId);
  if (!tab) return;
  send(tab, "\x03");
  tab.term.focus();
});

// ---- keeping in step with the rest of the app -----------------------------------------------------

new ResizeObserver(() => fitActive()).observe(stage);

on("view", (name) => {
  if (name !== "terminal") return;
  render();
  // The panes were hidden, so sizes may be stale.
  requestAnimationFrame(() => {
    fitActive();
    tabs.get(activeId)?.term.focus();
  });
});

on("overview", () => {
  if (state.view !== "terminal") return;
  if (!tabs.get(activeId)) renderEmpty();
  else if (titleSig !== [...tabs.values()].map(tabTitle).join("|")) render(); // a server name was learned
});

render();
