// Shared helpers and state for the browser client.

export const $ = (sel, root = document) => root.querySelector(sel);

/** Build a DOM element: h("button", { class: "btn", onclick: fn }, "Label"). */
export function h(tag, attrs, ...kids) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs ?? {})) {
    if (value === false || value == null) continue;
    if (key === "class") node.className = value;
    else if (key === "text") node.textContent = value;
    else if (key.startsWith("on")) node.addEventListener(key.slice(2), value);
    else if (value === true) node.setAttribute(key, "");
    else node.setAttribute(key, value);
  }
  for (const kid of kids.flat()) if (kid != null && kid !== false) node.append(kid);
  return node;
}

export async function api(method, path, body) {
  const res = await fetch(path, {
    method,
    headers: body ? { "content-type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  let data = null;
  try {
    data = await res.json();
  } catch {
    // non-JSON body
  }
  if (!res.ok) throw Object.assign(new Error(data?.error ?? `${res.status} ${res.statusText}`), { data });
  return data;
}

export const store = {
  get(key, fallback) {
    try {
      return JSON.parse(localStorage.getItem(`csm.${key}`)) ?? fallback;
    } catch {
      return fallback;
    }
  },
  set(key, value) {
    localStorage.setItem(`csm.${key}`, JSON.stringify(value));
  },
};

export const esc = (s) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

export function fmtDuration(ms) {
  if (ms < 1000) return `${ms} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`;
  const s = Math.round(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

export function fmtBytes(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

export function fmtTime(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  const sameDay = date.toDateString() === new Date().toDateString();
  return sameDay
    ? date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
    : date.toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

/** A button that asks "sure?" in place before doing something that cannot be undone. */
export function confirmButton(label, sureLabel, action, className = "link-btn danger") {
  let armed = false;
  let timer = null;
  const button = h("button", { class: className, type: "button" }, label);
  button.addEventListener("click", (e) => {
    e.stopPropagation();
    if (!armed) {
      armed = true;
      button.textContent = sureLabel;
      timer = setTimeout(() => {
        armed = false;
        button.textContent = label;
      }, 4000);
      return;
    }
    clearTimeout(timer);
    armed = false;
    button.textContent = label;
    action();
  });
  return button;
}

export const state = {
  status: null,
  mcpOk: null,
  // Saved servers and groups (refreshed when they change) and what is live (refreshed often).
  overview: { capabilities: {}, hosts: [], groups: [], connections: [], sessions: [], forwards: [] },
  hostsByName: new Map(),
  serversHash: "",
  testing: 0, // connection tests running on the server
  overviewSig: "",
  view: "chat",
  targets: new Set(store.get("targets", [])), // server names
  targetGroups: new Set(store.get("targetGroups", [])), // group names
  convMeta: null, // { kind, runId, target } of the open conversation
  tests: new Map(), // host name -> { kind: "busy" | "ok" | "bad", text, hostKey?, retry? }
  confirmRemove: null, // host name awaiting "really remove?"
  sideSearch: "", // text in the sidebar's server search box
  labels: new Map(), // connection / session id -> server name
  conversations: [],
  convId: null,
  stream: null,
  items: [],
  nodes: [],
  openState: new Map(), // item index -> the operator's explicit open/closed choice
  running: false,
  approvalMode: store.get("approvalMode", "auto"),
  allowReboot: store.get("allowReboot", false), // chat default: skip the per-reboot approval when on
  planMode: store.get("planMode", false), // chat default: Claude proposes a plan and waits for approval before changing anything
  context: 0, // tokens in Claude's context at its last step
  usage: null,
  editing: null, // host profile being edited in the dialog
};

/** Functions one module offers to the others (set at load time, called later). */
export const actions = {};

const listeners = {};
export const on = (event, fn) => (listeners[event] ??= []).push(fn);
export const emit = (event, payload) => {
  for (const fn of listeners[event] ?? []) fn(payload);
};

/** Which server a connection or shell id belongs to, as far as the client has learned. */
export function serverLabel(id) {
  return state.labels.get(id) ?? null;
}

/** Replace a node's children, skipping null / false entries (so `cond && h(...)` works). */
export function fill(node, ...kids) {
  node.replaceChildren(...kids.flat().filter((kid) => kid != null && kid !== false));
}

/** How a server signs in, in a word or two. */
export function authLabel(host) {
  if (host.hasPrivateKeyPath) return "key file";
  if (host.hasPrivateKey) return "saved key";
  if (host.passwordSecret) return "password in vault";
  if (host.passwordEnv) return "password from env";
  if (host.hasPassword) return "password";
  if (host.useAgent) return "ssh agent";
  return "no credentials";
}

/** The servers the current target selection covers: ticked servers plus members of ticked groups. */
export function targetedServers() {
  const { targets, targetGroups } = state;
  if (targets.size === 0 && targetGroups.size === 0) return [];
  return state.overview.hosts.filter((host) => targets.has(host.name) || host.groups?.some((g) => targetGroups.has(g))).map((host) => host.name);
}

export function saveTargets() {
  store.set("targets", [...state.targets]);
  store.set("targetGroups", [...state.targetGroups]);
}

export const plural = (n, word, many = `${word}s`) => `${n.toLocaleString()} ${n === 1 ? word : many}`;

export function fmtAgo(at) {
  const s = Math.max(0, Math.round((Date.now() - at) / 1000));
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86_400) return `${Math.floor(s / 3600)} h ago`;
  return `${Math.floor(s / 86_400)} d ago`;
}

/** The phone layout (keep in step with the max-width in styles.css). */
export const narrow = window.matchMedia("(max-width: 860px)");
/** A touch screen without a mouse. */
export const touch = window.matchMedia("(pointer: coarse)");

/**
 * A list that stays fast with tens of thousands of rows: only the rows in view exist in the
 * page. Rows must all be the same height: `rowHeight` pixels, or a function returning it (read on
 * every draw, so it can differ between the phone and desktop layouts). `render(item, index)`
 * returns one row element.
 */
export function virtualList(container, { rowHeight: height, render }) {
  const heightOf = typeof height === "function" ? height : () => height;
  let rowHeight = heightOf();
  const spacer = h("div", { class: "vlist-spacer" });
  const rows = h("div", { class: "vlist-rows" });
  spacer.append(rows);
  container.append(spacer);
  let items = [];
  let range = [-1, -1];
  let queued = false;
  const draw = (force) => {
    queued = false;
    const next = heightOf();
    if (next !== rowHeight) {
      rowHeight = next;
      spacer.style.height = `${items.length * rowHeight}px`;
      force = true;
    }
    const start = Math.max(0, Math.floor(container.scrollTop / rowHeight) - 10);
    const end = Math.min(items.length, Math.ceil((container.scrollTop + container.clientHeight) / rowHeight) + 10);
    if (!force && start === range[0] && end === range[1]) return;
    range = [start, end];
    rows.style.transform = `translateY(${start * rowHeight}px)`;
    rows.replaceChildren(...items.slice(start, end).map((item, i) => render(item, start + i)));
  };
  const schedule = () => {
    if (queued) return;
    queued = true;
    requestAnimationFrame(() => draw(false));
  };
  container.addEventListener("scroll", schedule, { passive: true });
  new ResizeObserver(schedule).observe(container);
  return {
    set(next) {
      items = next;
      spacer.style.height = `${items.length * rowHeight}px`;
      draw(true);
    },
    redraw: () => draw(true),
    get items() {
      return items;
    },
  };
}
