import { $, h, fill, api, state, actions, on, virtualList, fmtTime, confirmButton } from "./core.js";

let summaries = [];
let current = null;
let currentId = null; // the run being shown (set before its data arrives)
let stream = null;
let runTargets = { servers: [], groups: [] };
let retryScope = "unfinished";
const runList = $("#run-list");
const targets = virtualList($("#run-targets"), { rowHeight: 64, render: targetRow });
const runForm = $("#run-form");
const runDialog = $("#run-dialog");
const retryDialog = $("#retry-dialog");

function showRunError(error) {
	const banner = $("#run-banner");
	banner.hidden = false;
	banner.textContent = error.message;
}

async function refreshRuns() {
	try {
		summaries = (await api("GET", "/api/runs")).runs;
		const active = summaries.filter((run) => run.status === "running" || run.status === "paused").length;
		for (const badge of [$("#runs-badge"), $("#tab-runs-badge")]) {
			badge.hidden = !active;
			badge.textContent = String(active);
		}
		$("#run-empty").hidden = summaries.length > 0;
		fill(runList, ...summaries.map((run) => h("li", { class: "row" }, h("button", { class: "link-btn run-list-item", type: "button", onclick: () => showRun(run.id) }, h("strong", { text: run.title }), h("span", { class: "hint", text: `${run.status} · ${run.total} servers · ${fmtTime(run.createdAt)}` })))));
	} catch (error) { showRunError(error); }
}

function targetRow(target) {
	return h("div", { class: "run-target" },
		h("div", { class: "run-target-name" }, h("strong", { text: target.name }), h("span", { class: `run-status status-${target.status}`, text: target.status.replaceAll("_", " ") })),
		h("span", { class: "run-summary", title: target.summary || target.pending?.reason || "", text: target.summary || target.pending?.reason || "" }),
		target.convId && h("button", { class: "btn small", type: "button", onclick: () => actions.openConversation(target.convId, { remember: false }) }, "Transcript"));
}

function showRun(id) {
	if (id === currentId && stream && stream.readyState !== EventSource.CLOSED) {
		actions.showView("runs");
		return;
	}
	currentId = id;
	actions.showView("runs");
	if (stream) stream.close();
	current = null;
	render();
	stream = new EventSource(`/api/runs/${encodeURIComponent(id)}/stream`);
	stream.onmessage = (event) => {
		const update = JSON.parse(event.data);
		if (update.ev === "snapshot") current = update.run;
		else if (current && update.ev === "target") { Object.assign(current.targets[update.index], update.patch); current.counts = update.counts; }
		else if (current && update.ev === "run") { Object.assign(current, update.patch); current.counts = update.counts; }
		render();
	};
	stream.onerror = () => { if (stream?.readyState === EventSource.CLOSED) showRunError(new Error("Run stream closed.")); };
}
actions.showRun = showRun;

/** Back to the list of runs (on phones the list and a run are separate pages). */
function closeRun() {
	stream?.close();
	stream = null;
	current = null;
	currentId = null;
	render();
}
actions.closeRun = closeRun;
actions.runsRoute = () => (currentId ? `runs/${encodeURIComponent(currentId)}` : "runs");
$("#run-back").addEventListener("click", () => actions.back(() => { closeRun(); actions.setRoute("runs", { replace: true }); }));
on("view-reset", (view) => { if (view === "runs" && currentId) { closeRun(); actions.setRoute("runs", { replace: true }); } });

async function command(name, body) {
	try { await api("POST", `/api/runs/${encodeURIComponent(current.id)}/${name}`, body); await refreshRuns(); }
	catch (error) { showRunError(error); }
}

function render() {
	const head = $("#run-head");
	const banner = $("#run-banner");
	const approvals = $("#run-approvals");
	const filters = $("#run-filters");
	$("#view-runs").classList.toggle("detail", Boolean(currentId));
	if (!current) { fill(head); fill(filters); targets.set([]); banner.hidden = true; approvals.hidden = true; return; }
	const counts = Object.entries(current.counts ?? {}).map(([status, count]) => `${count} ${status}`).join(" · ");
	fill(head, h("div", { class: "run-heading" }, h("strong", { text: current.title }), h("span", { class: "hint", text: `${current.status} · ${counts}` })),
		current.status === "running" && h("button", { class: "btn small", type: "button", onclick: () => command("pause") }, "Pause"),
		current.status !== "running" && current.status !== "done" && h("button", { class: "btn small primary", type: "button", onclick: () => command("resume") }, "Resume"),
		current.status !== "done" && current.status !== "stopped" && confirmButton("Stop", "Confirm stop", () => command("stop"), "btn small"),
		h("button", { class: "btn small", type: "button", onclick: () => openRetry("unfinished") }, "Retry unfinished"),
		current.status !== "running" && confirmButton("Delete", "Confirm delete", async () => { try { await api("DELETE", `/api/runs/${encodeURIComponent(current.id)}`); closeRun(); actions.setRoute("runs", { replace: true }); await refreshRuns(); } catch (error) { showRunError(error); } }, "btn small"));
	banner.hidden = !current.pauseReason;
	banner.textContent = current.pauseReason ?? "";
	const waiting = current.targets.filter((target) => target.status === "waiting" && target.pending);
	approvals.hidden = waiting.length === 0;
	fill(approvals, ...waiting.map((target) => h("div", { class: "run-approval" },
		h("strong", { text: `${target.name}: ${target.pending.tool}` }),
		h("span", { text: target.pending.reason ?? "Approval required" }),
		h("pre", { text: JSON.stringify(target.pending.input, null, 2) }),
		h("button", { class: "btn small primary", type: "button", onclick: () => command("approvals", { approve: true, servers: [target.name] }) }, "Approve"),
		h("button", { class: "btn small", type: "button", onclick: () => command("approvals", { approve: false, servers: [target.name] }) }, "Decline"))));
	if (!$("#run-search")) {
		fill(filters, h("input", { id: "run-search", type: "search", placeholder: "Search servers", "aria-label": "Search run servers", oninput: renderTargets }),
			h("select", { id: "run-status-filter", "aria-label": "Filter run status", onchange: renderTargets }, ...["", "pending", "running", "waiting", "succeeded", "failed", "attention", "stopped", "interrupted"].map((status) => h("option", { value: status }, status || "All statuses"))));
	}
	renderTargets();
}

function renderTargets() {
	if (!current) return;
	const query = $("#run-search")?.value.toLowerCase() ?? "";
	const status = $("#run-status-filter")?.value ?? "";
	targets.set(current.targets.filter((target) => (!status || target.status === status) && (!query || `${target.name} ${target.summary}`.toLowerCase().includes(query))));
}

actions.openRunDialog = ({ task = "", servers = [], groups = [] } = {}) => {
	runTargets = { servers, groups };
	runForm.reset();
	runForm.elements.task.value = task;
	const chooseGroup = !servers.length && !groups.length;
	$("#run-dialog-group").hidden = !chooseGroup;
	fill(runForm.elements.group, ...state.overview.groups.map((group) => h("option", { value: group.name }, `${group.name} (${group.count})`)));
	$("#run-dialog-targets").textContent = chooseGroup ? "Choose a group." : `${servers.length} individual servers, ${groups.length} groups selected.`;
	$("#run-dialog-error").hidden = true;
	runDialog.showModal();
};
$("#run-new").addEventListener("click", () => actions.openRunDialog());
runForm.addEventListener("submit", async (event) => {
	event.preventDefault();
	const form = runForm.elements;
	const groups = $("#run-dialog-group").hidden ? runTargets.groups : [form.group.value].filter(Boolean);
	$("#run-dialog-start").disabled = true;
	try {
		const run = await api("POST", "/api/runs", { task: form.task.value, targets: runTargets.servers, groups, options: { concurrency: form.concurrency.value, maxFailures: form.maxFailures.value, canary: form.canary.checked, allowFlagged: form.allowFlagged.checked, allowReboot: form.allowReboot.checked } });
		runDialog.close();
		await refreshRuns();
		showRun(run.id);
	} catch (error) { $("#run-dialog-error").hidden = false; $("#run-dialog-error").textContent = error.message; }
	finally { $("#run-dialog-start").disabled = false; }
});

function openRetry(scope) {
	retryScope = scope;
	$("#retry-form").reset();
	$("#retry-note").textContent = `Retry ${scope} servers in this run.`;
	retryDialog.showModal();
}
$("#retry-form").addEventListener("submit", async (event) => { event.preventDefault(); await command("retry", { scope: retryScope, text: event.currentTarget.elements.text.value }); retryDialog.close(); });
for (const dialog of [runDialog, retryDialog]) dialog.querySelector("[data-close]").addEventListener("click", () => dialog.close());
on("view", (view) => { if (view === "runs") { refreshRuns(); render(); } });
refreshRuns();
setInterval(refreshRuns, 15000);