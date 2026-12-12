// Security (safety guard, host keys, secret vault), Recordings, and the import / forward dialogs.

import { $, h, api, state, actions, on, serverLabel, confirmButton, fmtBytes, fmtTime, fill } from "./core.js";

const lines = (text) => text.split("\n").map((s) => s.trim()).filter(Boolean);

function flash(node, text, isError = false) {
  node.textContent = text;
  node.classList.toggle("error", isError);
  if (!isError && text) setTimeout(() => node.textContent === text && (node.textContent = ""), 4000);
}

function table(node, headers, rows, emptyText) {
  if (rows.length === 0) {
    node.replaceChildren(h("tbody", null, h("tr", null, h("td", { class: "hint", text: emptyText }))));
    return;
  }
  node.replaceChildren(
    h("thead", null, h("tr", null, headers.map((text) => h("th", { text })))),
    h("tbody", null, rows.map((cells) => h("tr", null, cells.map((cell) => h("td", null, cell))))),
  );
}

// ================================================================================================
// Security
// ================================================================================================

async function loadSecurity() {
  const caps = state.overview.capabilities ?? {};
  $("#card-safety").hidden = !caps.safety;
  $("#card-hostkeys").hidden = !caps.hostKeys;
  $("#card-secrets").hidden = !caps.secrets;
  await Promise.all([caps.safety && loadSafety(), caps.hostKeys && loadHostKeys(), caps.secrets && loadSecrets()]);
}

// ---- destructive-command guard --------------------------------------------------------------------

function showSafety(settings) {
  $("#safety-enabled").checked = Boolean(settings.enabled);
  $("#safety-state").textContent = settings.enabled ? "On" : "Off";
  $("#safety-allow").value = (settings.allowlist ?? []).join("\n");
  $("#safety-deny").value = (settings.denylist ?? []).join("\n");
}

async function loadSafety() {
  try {
    showSafety(await api("GET", "/api/safety"));
  } catch (err) {
    flash($("#safety-msg"), err.message, true);
  }
}

async function saveSafety() {
  try {
    const saved = await api("PUT", "/api/safety", {
      enabled: $("#safety-enabled").checked,
      allowlist: lines($("#safety-allow").value),
      denylist: lines($("#safety-deny").value),
    });
    showSafety(saved);
    flash($("#safety-msg"), saved.enabled ? "Saved. The guard is on." : "Saved. The guard is off: destructive commands will run without a second look.");
  } catch (err) {
    flash($("#safety-msg"), err.message, true);
  }
}

$("#safety-save").addEventListener("click", saveSafety);
$("#safety-enabled").addEventListener("change", (e) => {
  $("#safety-state").textContent = e.target.checked ? "On" : "Off";
  saveSafety();
});

// ---- host keys ------------------------------------------------------------------------------------

async function loadHostKeys() {
  try {
    const { hosts = [] } = await api("GET", "/api/hostkeys");
    table(
      $("#hostkey-table"),
      ["Server", "Key type", "Fingerprint"],
      hosts.map((k) => [k.hostToken, k.type ?? "", h("code", { class: "fingerprint", text: `SHA256:${k.fingerprintSha256}` })]),
      "No host keys are trusted yet. They are added the first time you connect to a server.",
    );
  } catch (err) {
    flash($("#hostkey-msg"), err.message, true);
  }
}

$("#hostkey-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const f = e.target.elements;
  try {
    await api("POST", "/api/hostkeys", { host: f.host.value, port: f.port.value, fingerprintSha256: f.fingerprint.value });
    e.target.reset();
    flash($("#hostkey-msg"), "Trusted.");
    loadHostKeys();
  } catch (err) {
    flash($("#hostkey-msg"), err.message, true);
  }
});

// ---- secret vault ---------------------------------------------------------------------------------

async function loadSecrets() {
  try {
    const { secrets = [] } = await api("GET", "/api/secrets");
    table(
      $("#secret-table"),
      ["Name", "Used by", ""],
      secrets.map((s) => [
        h("code", { text: s.name }),
        s.usedBy.length ? s.usedBy.join(", ") : h("span", { class: "hint", text: "not used by a server" }),
        h(
          "span",
          { class: "row-actions" },
          h(
            "button",
            {
              class: "link-btn",
              type: "button",
              onclick: () => {
                const f = $("#secret-form").elements;
                f.name.value = s.name;
                f.value.focus();
              },
            },
            "Replace value",
          ),
          confirmButton("Remove", s.usedBy.length ? `Remove? ${s.usedBy.join(", ")} will stop connecting.` : "Really remove?", async () => {
            await api("DELETE", `/api/secrets/${encodeURIComponent(s.name)}`).catch((err) => flash($("#secret-msg"), err.message, true));
            loadSecrets();
          }),
        ),
      ]),
      "The vault is empty. Passwords you enter for a server are stored here when its form says so.",
    );
  } catch (err) {
    flash($("#secret-msg"), err.message, true);
  }
}

$("#secret-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const f = e.target.elements;
  try {
    await api("PUT", `/api/secrets/${encodeURIComponent(f.name.value.trim())}`, { value: f.value.value });
    e.target.reset();
    flash($("#secret-msg"), "Saved.");
    loadSecrets();
  } catch (err) {
    flash($("#secret-msg"), err.message, true);
  }
});

// ================================================================================================
// Recordings
// ================================================================================================

let recordings = [];
let openRecording = null;
let recordingPicked = false;

actions.showRecording = showRecording;
actions.closeRecording = () => {
  recordingPicked = false;
  $("#view-recordings").classList.remove("detail");
};
actions.recordingsRoute = () => (recordingPicked && openRecording ? `recordings/${encodeURIComponent(openRecording)}` : "recordings");

// Escape sequences are stripped for reading; the Terminal view shows live shells with them intact.
const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g;

async function loadRecordings() {
  try {
    recordings = (await api("GET", "/api/recordings")).recordings ?? [];
  } catch (err) {
    $("#rec-head").textContent = err.message;
    return;
  }
  renderRecordingList();
  if (!openRecording && recordings.length) showRecording(recordings[0].sessionId);
}

function renderRecordingList() {
  const live = new Set(state.overview.sessions.map((s) => s.id));
  $("#rec-empty").hidden = recordings.length > 0;
  $("#rec-list").replaceChildren(
    ...recordings.map((r) =>
      h(
        "li",
        {
          class: `row chat${r.sessionId === openRecording ? " active" : ""}`,
          tabindex: "0",
          onclick: () => showRecording(r.sessionId, { picked: true }),
          onkeydown: (e) => e.key === "Enter" && showRecording(r.sessionId, { picked: true }),
        },
        h("span", { class: "grow" }, serverLabel(r.sessionId) ? `${serverLabel(r.sessionId)} · ` : "", r.sessionId.replace(/^sh_/, "")),
        live.has(r.sessionId) && h("span", { class: "badge live", text: "live" }),
        h("span", { class: "sub", text: `${fmtTime(r.mtime)} · ${fmtBytes(r.size ?? 0)}` }),
      ),
    ),
  );
}

/**
 * Show one recording. `picked`: the operator chose it (on phones that opens it as its own page;
 * the first recording shown automatically stays behind the list there).
 */
async function showRecording(sessionId, { picked = false } = {}) {
  openRecording = sessionId;
  if (picked) {
    recordingPicked = true;
    $("#view-recordings").classList.add("detail");
    actions.showView("recordings");
  }
  renderRecordingList();
  const head = $("#rec-head");
  const body = $("#rec-body");
  head.replaceChildren(h("span", { class: "hint", text: "Loading…" }));
  body.replaceChildren();
  try {
    const rec = await api("GET", `/api/recordings/${encodeURIComponent(sessionId)}`);
    if (openRecording !== sessionId) return;
    const live = state.overview.sessions.some((s) => s.id === sessionId);
    fill(
      head,
      h("strong", { text: `${serverLabel(sessionId) ? `${serverLabel(sessionId)} · ` : ""}${sessionId}` }),
      h("span", { class: "hint", text: rec.path ?? "" }),
      rec.truncated && h("span", { class: "badge", text: "truncated" }),
      live && h("button", { class: "btn small", type: "button", onclick: () => actions.openTerminal(sessionId) }, "Open live in Terminal"),
    );
    // Recording format: "## open {...}" / "## close {...}" markers, raw shell output, and each
    // chunk of input as a line starting with "<< ".
    const text = String(rec.content ?? "").replace(ANSI_RE, "").replace(/\r\n?/g, "\n");
    for (const line of text.split("\n")) {
      const kind = line.startsWith("## ") ? "dim" : line.startsWith("<< ") ? "typed" : null;
      body.append(kind ? h("span", { class: kind, text: `${line}\n` }) : `${line}\n`);
    }
  } catch (err) {
    head.replaceChildren(h("span", { class: "hint error", text: err.message }));
  }
}

$("#rec-refresh").addEventListener("click", loadRecordings);
$("#rec-back").addEventListener("click", () =>
  actions.back(() => {
    actions.closeRecording();
    actions.setRoute("recordings", { replace: true });
  }),
);

// ================================================================================================
// Import from SSH config
// ================================================================================================

const importDialog = $("#import-dialog");

async function loadImportList() {
  const msg = $("#import-msg");
  try {
    const { hosts = [] } = await api("GET", "/api/ssh-config");
    table(
      $("#import-table"),
      ["Host", "Address", "Details", ""],
      hosts.map((entry) => [
        h("strong", { text: entry.alias }),
        `${entry.user ? `${entry.user}@` : ""}${entry.hostName ?? entry.alias}${entry.port && entry.port !== 22 ? `:${entry.port}` : ""}`,
        [entry.identityFile && `key ${entry.identityFile}`, entry.proxyJump && `via ${entry.proxyJump}`].filter(Boolean).join(" · ") || h("span", { class: "hint", text: "—" }),
        entry.imported
          ? h("span", { class: "badge", text: "saved" })
          : h(
              "button",
              {
                class: "btn small",
                type: "button",
                onclick: async (e) => {
                  e.target.disabled = true;
                  try {
                    await api("POST", "/api/ssh-config/import", { alias: entry.alias });
                    flash(msg, `Imported ${entry.alias}.`);
                    await actions.refreshOverview();
                    loadImportList();
                  } catch (err) {
                    e.target.disabled = false;
                    flash(msg, err.message, true);
                  }
                },
              },
              "Import",
            ),
      ]),
      "No hosts found in ~/.ssh/config.",
    );
    $("#import-all").disabled = hosts.every((entry) => entry.imported);
  } catch (err) {
    flash(msg, err.message, true);
  }
}

actions.openImportDialog = () => {
  $("#import-msg").textContent = "";
  importDialog.showModal();
  loadImportList();
};

$("#import-close").addEventListener("click", () => importDialog.close());
$("#import-all").addEventListener("click", async () => {
  try {
    await api("POST", "/api/ssh-config/import-all", {});
    flash($("#import-msg"), "Imported every host that has a user set.");
    await actions.refreshOverview();
    loadImportList();
  } catch (err) {
    flash($("#import-msg"), err.message, true);
  }
});

// ================================================================================================
// Port forwards
// ================================================================================================

const forwardDialog = $("#forward-dialog");
const forwardForm = $("#forward-form");
let forwardConnection = null;

const FORWARD_TEXT = {
  local: {
    explain: "Opens a port on the computer running ssh-terminal. Connections to it travel through SSH and come out at an address the server can reach.",
    bind: "Listen on (ssh-terminal's computer)",
    target: "Send to (as seen from the server)",
  },
  remote: {
    explain: "Opens a port on the server. Connections to it travel back through SSH to an address ssh-terminal's computer can reach.",
    bind: "Listen on (the server)",
    target: "Send to (as seen from ssh-terminal's computer)",
  },
  dynamic: {
    explain: "Opens a SOCKS5 proxy on the computer running ssh-terminal. Programs that use it reach the network from the server's side.",
    bind: "Proxy listens on (ssh-terminal's computer)",
    target: "",
  },
};

function showForwardFields() {
  const type = forwardForm.elements.type.value;
  const text = FORWARD_TEXT[type];
  $("#forward-explain").textContent = text.explain;
  $("#forward-bind-label").textContent = text.bind;
  $("#forward-target-label").textContent = text.target;
  for (const node of forwardForm.querySelectorAll("[data-forward]")) node.hidden = !node.dataset.forward.split(" ").includes(type);
}
for (const radio of forwardForm.querySelectorAll('input[name="type"]')) radio.addEventListener("change", showForwardFields);

actions.openForwardDialog = (connection) => {
  forwardConnection = connection;
  forwardForm.reset();
  $("#forward-title").textContent = `Forward a port through ${connection.profile ?? connection.label ?? connection.host}`;
  $("#forward-error").hidden = true;
  showForwardFields();
  forwardDialog.showModal();
  forwardForm.elements.bindPort.focus();
};

forwardForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  const f = forwardForm.elements;
  try {
    await api("POST", `/api/connections/${encodeURIComponent(forwardConnection.id)}/forwards`, {
      type: f.type.value,
      bindHost: f.bindHost.value,
      bindPort: f.bindPort.value,
      targetHost: f.targetHost.value,
      targetPort: f.targetPort.value,
    });
    forwardDialog.close();
    actions.refreshOverview();
  } catch (err) {
    const box = $("#forward-error");
    box.textContent = err.message;
    box.hidden = false;
  }
});
$("#forward-cancel").addEventListener("click", () => forwardDialog.close());

// ================================================================================================

on("view", (name) => {
  if (name === "security") loadSecurity();
  if (name === "recordings") loadRecordings();
});
