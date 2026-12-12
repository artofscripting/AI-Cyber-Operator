import { $, h, fill, api, state, actions, on, authLabel, virtualList, confirmButton, narrow } from "./core.js";

const selected = new Set();
const search = $("#srv-search");
const groupFilter = $("#srv-group");
const tagFilter = $("#srv-tag");
const statusFilter = $("#srv-status");
let sort = "name";
let editingGroup = null;
let overviewSignature = "";

// On phones each server is a two-line card instead of a table row.
const list = virtualList($("#srv-list"), { rowHeight: () => (narrow.matches ? 76 : 54), render: serverRow });
narrow.addEventListener("change", () => list.redraw());

function serverRow(host) {
	const checked = selected.has(host.name);
	const connected = state.overview.connections.some((connection) => connection.profile === host.name);
	const status = connected ? "Connected" : host.test?.busy ? "Testing" : host.test?.ok ? "Passed" : host.test ? "Failed" : "Not tested";
	const tone = connected || host.test?.ok ? "ok" : host.test && !host.test.busy ? "bad" : "";
	const checkbox = h("input", { type: "checkbox", "aria-label": `Select ${host.name}` });
	checkbox.checked = checked;
	checkbox.addEventListener("change", () => {
		if (checkbox.checked) selected.add(host.name); else selected.delete(host.name);
		renderSelection();
	});
	if (narrow.matches) {
		const address = `${host.username}@${host.host}${host.port && host.port !== 22 ? `:${host.port}` : ""}`;
		const extras = [...(host.groups ?? []), ...(host.tags ?? [])];
		return h("div", { class: `srv-card${checked ? " selected" : ""}` },
			h("label", { class: "srv-card-check" }, checkbox),
			h("button", { class: "srv-card-main", type: "button", title: `Edit ${host.name}`, onclick: () => actions.editHost(host) },
				h("span", { class: "srv-card-top" },
					h("strong", { text: host.name }),
					h("span", { class: `srv-card-status ${tone}` }, h("span", { class: `dot ${tone}` }), status)),
				h("span", { class: "srv-card-sub" },
					h("span", { class: "mono", text: address }),
					extras.slice(0, 3).map((tag) => h("span", { class: "server-tag", text: tag })),
					extras.length > 3 && h("span", { class: "hint", text: `+${extras.length - 3}` }))),
			h("span", { class: "chev", "aria-hidden": "true", text: "›" }));
	}
	return h("div", { class: "srv-grid srv-row" }, checkbox,
		h("strong", { title: host.name, text: host.name }),
		h("span", { title: `${host.username}@${host.host}:${host.port ?? 22}`, text: `${host.username}@${host.host}:${host.port ?? 22}` }),
		h("span", { title: (host.groups ?? []).join(", "), text: (host.groups ?? []).join(", ") || "-" }),
		h("span", { class: "server-tags", title: (host.tags ?? []).join(", ") }, ...(host.tags ?? []).map((tag) => h("span", { class: "server-tag", text: tag }))),
		h("span", { text: authLabel(host) }),
		h("span", { title: host.test?.error ?? host.test?.info ?? "", text: status }),
		h("button", { class: "link-btn", type: "button", onclick: () => actions.editHost(host) }, "Edit"));
}

function render() {
	const groups = state.overview.groups;
	const currentGroup = groupFilter.value;
	fill(groupFilter, h("option", { value: "" }, "All groups"), ...groups.map((group) => h("option", { value: group.name }, `${group.name} (${group.count})`)));
	groupFilter.value = groups.some((group) => group.name === currentGroup) ? currentGroup : "";
	const currentTag = tagFilter.value;
	const tags = [...new Set(state.overview.hosts.flatMap((host) => host.tags ?? []))].sort((left, right) => left.localeCompare(right, undefined, { numeric: true }));
	fill(tagFilter, h("option", { value: "" }, "All tags"), ...tags.map((tag) => h("option", { value: tag }, tag)));
	tagFilter.value = tags.includes(currentTag) ? currentTag : "";
	const query = search.value.trim().toLowerCase();
	const connected = new Set(state.overview.connections.map((connection) => connection.profile));
	const hosts = state.overview.hosts.filter((host) => {
		if (groupFilter.value && !host.groups?.includes(groupFilter.value)) return false;
		if (tagFilter.value && !host.tags?.includes(tagFilter.value)) return false;
		if (query && ![host.name, host.host, host.username, host.description, ...(host.groups ?? []), ...(host.tags ?? [])].some((value) => String(value ?? "").toLowerCase().includes(query))) return false;
		if (statusFilter.value === "connected") return connected.has(host.name);
		if (statusFilter.value === "untested") return !host.test;
		if (statusFilter.value === "ok") return host.test?.ok === true;
		if (statusFilter.value === "failed") return host.test?.ok === false;
		return true;
	}).sort((left, right) => String(sort === "address" ? left.host : left.name).localeCompare(String(sort === "address" ? right.host : right.name), undefined, { numeric: true }));
	list.set(hosts);
	$("#srv-count").textContent = `${hosts.length.toLocaleString()} servers`;
	$("#srv-empty").hidden = hosts.length > 0;
	$("#srv-empty").textContent = "No servers match.";
	renderSelection();
	renderGroup();
}

function renderSelection() {
	const shown = list.items;
	const all = $("#srv-all");
	const checked = shown.filter((host) => selected.has(host.name)).length;
	all.checked = shown.length > 0 && checked === shown.length;
	all.indeterminate = checked > 0 && checked < shown.length;
	const bar = $("#srv-selbar");
	bar.hidden = selected.size === 0;
	if (!selected.size) return;
	const choices = h("select", { "aria-label": "Select group" }, h("option", { value: "" }, "Choose group"), ...state.overview.groups.map((group) => h("option", { value: group.name }, group.name)));
	const tagInput = h("input", { type: "text", placeholder: "Tag name", "aria-label": "Tag name", maxlength: "63", list: "server-tag-options" });
	const tagOptions = h("datalist", { id: "server-tag-options" }, ...[...new Set(state.overview.hosts.flatMap((host) => host.tags ?? []))].sort().map((tag) => h("option", { value: tag })));
	const names = () => [...selected];
	const changeGroup = async (operation) => {
		if (!choices.value) return;
		await api("POST", `/api/groups/${encodeURIComponent(choices.value)}/members`, { [operation]: names() });
		await actions.refreshOverview();
	};
	const changeTag = async (operation) => {
		const tag = tagInput.value.trim();
		if (!tag) throw new Error("Enter a tag name.");
		await api("POST", "/api/servers/tags", { names: names(), [operation]: [tag] });
		await actions.refreshOverview();
	};
	fill(bar, h("strong", { text: `${selected.size.toLocaleString()} selected` }),
		h("button", { class: "btn small", type: "button", onclick: () => actions.openRunDialog({ servers: names() }) }, "Run task"),
		h("button", { class: "btn small", type: "button", onclick: async () => { await api("POST", "/api/servers/test", { names: names() }); await actions.refreshOverview(); } }, "Test"),
		choices,
		h("button", { class: "btn small", type: "button", onclick: () => changeGroup("add").catch(showError) }, "Add to group"),
		h("button", { class: "btn small", type: "button", onclick: () => changeGroup("remove").catch(showError) }, "Remove from group"),
		tagInput, tagOptions,
		h("button", { class: "btn small", type: "button", onclick: () => changeTag("add").catch(showError) }, "Add tag"),
		h("button", { class: "btn small", type: "button", onclick: () => changeTag("remove").catch(showError) }, "Remove tag"),
		confirmButton("Delete servers", "Confirm delete", async () => { try { await api("POST", "/api/hosts/bulk-delete", { names: names() }); selected.clear(); await actions.refreshOverview(); } catch (error) { showError(error); } }),
		h("button", { class: "link-btn", type: "button", onclick: () => { selected.clear(); render(); } }, "Clear"));
}

function showError(error) {
	const bar = $("#srv-selbar");
	bar.hidden = false;
	bar.append(h("span", { class: "hint error", text: error.message }));
}

function renderGroup() {
	const bar = $("#srv-groupbar");
	const group = state.overview.groups.find((item) => item.name === groupFilter.value);
	bar.hidden = !group;
	if (!group) return;
	fill(bar, h("strong", { text: group.name }), h("span", { class: "hint", text: group.description }),
		h("button", { class: "btn small", type: "button", onclick: () => actions.openRunDialog({ groups: [group.name] }) }, "Run group"),
		h("button", { class: "btn small", type: "button", onclick: () => openGroup(group) }, "Edit group"),
		confirmButton("Delete group", "Confirm delete", async () => { try { await api("DELETE", `/api/groups/${encodeURIComponent(group.name)}`); groupFilter.value = ""; await actions.refreshOverview(); } catch (error) { showError(error); } }));
}

actions.showServers = ({ group = "", query = "" } = {}) => { actions.showView("servers"); groupFilter.value = group; search.value = query; render(); };
for (const input of [search, groupFilter, tagFilter, statusFilter]) input.addEventListener("input", render);
$("#srv-all").addEventListener("change", (event) => { for (const host of list.items) event.target.checked ? selected.add(host.name) : selected.delete(host.name); render(); });
for (const button of document.querySelectorAll("[data-sort]")) button.addEventListener("click", () => { sort = button.dataset.sort; render(); });
on("overview", () => {
	const signature = JSON.stringify([state.serversHash, state.overview.connections.map((connection) => [connection.id, connection.profile])]);
	if (signature === overviewSignature) return;
	overviewSignature = signature;
	render();
});
on("view", (view) => { if (view === "servers") render(); });

const groupDialog = $("#group-dialog");
const groupForm = $("#group-form");
function openGroup(group = null) {
	editingGroup = group;
	groupForm.reset();
	groupForm.elements.name.value = group?.name ?? "";
	groupForm.elements.description.value = group?.description ?? "";
	$("#group-title").textContent = group ? "Edit group" : "New group";
	$("#group-add-selected").hidden = Boolean(group) || !selected.size;
	$("#group-add-selected span").textContent = `Add ${selected.size} selected servers`;
	$("#group-error").hidden = true;
	groupDialog.showModal();
}
$("#srv-new-group").addEventListener("click", () => openGroup());
groupForm.addEventListener("submit", async (event) => {
	event.preventDefault();
	const form = groupForm.elements;
	try {
		const body = { name: form.name.value.trim(), description: form.description.value.trim() };
		if (!editingGroup && form.addSelected.checked) body.members = [...selected];
		await api(editingGroup ? "PATCH" : "POST", editingGroup ? `/api/groups/${encodeURIComponent(editingGroup.name)}` : "/api/groups", body);
		groupDialog.close();
		await actions.refreshOverview();
		groupFilter.value = body.name;
		render();
	} catch (error) { $("#group-error").hidden = false; $("#group-error").textContent = error.message; }
});

const bulkDialog = $("#bulk-dialog");
const bulkForm = $("#bulk-form");
function entries() {
	return bulkForm.elements.lines.value.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).map((line) => {
		const parts = line.split(/[\s,]+/);
		if (parts.length === 1) {
			const at = parts[0].lastIndexOf("@");
			const host = at < 0 ? parts[0] : parts[0].slice(at + 1);
			return { name: host, host, username: at < 0 ? "" : parts[0].slice(0, at) };
		}
		return { name: parts[0], host: parts[1], username: parts[2], port: parts[3] };
	});
}
function updateBulk() {
	$("#bulk-preview").textContent = `${entries().length.toLocaleString()} servers listed`;
	for (const node of bulkForm.querySelectorAll("[data-bulk]")) node.hidden = node.dataset.bulk !== bulkForm.elements.auth.value;
}
$("#srv-bulk-add").addEventListener("click", () => {
	bulkForm.reset();
	fill($("#group-options"), ...state.overview.groups.map((group) => h("option", { value: group.name })));
	$("#bulk-error").hidden = true;
	updateBulk();
	bulkDialog.showModal();
});
bulkForm.addEventListener("input", updateBulk);
bulkForm.addEventListener("change", updateBulk);
bulkForm.addEventListener("submit", async (event) => {
	event.preventDefault();
	const form = bulkForm.elements;
	$("#bulk-submit").disabled = true;
	try {
		const result = await api("POST", "/api/hosts/bulk", { entries: entries(), group: form.group.value.trim(), defaults: { username: form.username.value.trim(), port: form.port.value, auth: form.auth.value, privateKeyPath: form.privateKeyPath.value.trim(), passphrase: form.passphrase.value, password: form.password.value, jumpHost: form.jumpHost.value.trim() } });
		await actions.refreshOverview();
		if (result.skipped) { $("#bulk-error").hidden = false; $("#bulk-error").textContent = `Added ${result.added}; skipped ${result.skipped}. ${result.results.map((item) => `${item.name}: ${item.error}`).join("; ")}`; }
		else bulkDialog.close();
	} catch (error) { $("#bulk-error").hidden = false; $("#bulk-error").textContent = error.message; }
	finally { $("#bulk-submit").disabled = false; }
});
for (const dialog of [groupDialog, bulkDialog]) dialog.querySelector("[data-close]").addEventListener("click", () => dialog.close());

// ---- export / import ---------------------------------------------------------------------------
$("#srv-export").addEventListener("click", () => {
	if (!confirm("The downloaded file contains your servers' credentials in clear text — passwords (including vault-stored ones), private keys and passphrases. Keep it somewhere safe. Continue?")) return;
	const link = h("a", { href: "/api/servers/export", download: `servers-${new Date().toISOString().slice(0, 10)}.json` });
	document.body.append(link);
	link.click();
	link.remove();
});

const srvImportDialog = $("#srv-import-dialog");
const srvImportForm = $("#srv-import-form");
$("#srv-import").addEventListener("click", () => {
	srvImportForm.reset();
	$("#srv-import-msg").textContent = "";
	$("#srv-import-replace-warn").hidden = true;
	srvImportDialog.showModal();
});
$("#srv-import-file").addEventListener("change", async (event) => { const file = event.target.files[0]; if (file) $("#srv-import-text").value = await file.text(); });
srvImportForm.addEventListener("change", () => { $("#srv-import-replace-warn").hidden = srvImportForm.mode.value !== "replace"; });
$("#srv-import-cancel").addEventListener("click", () => srvImportDialog.close());
srvImportForm.addEventListener("submit", async (event) => {
	event.preventDefault();
	const msg = $("#srv-import-msg");
	let doc;
	try { doc = JSON.parse($("#srv-import-text").value.trim()); }
	catch { msg.className = "hint error"; msg.textContent = "That is not valid JSON."; return; }
	const servers = Array.isArray(doc) ? doc : Array.isArray(doc.servers) ? doc.servers : null;
	if (!servers) { msg.className = "hint error"; msg.textContent = "Expected a servers array, or an object with a \"servers\" array."; return; }
	const mode = srvImportForm.mode.value;
	if (mode === "replace" && !confirm("Replace all removes every server that is not in this file. Continue?")) return;
	$("#srv-import-go").disabled = true;
	msg.className = "hint"; msg.textContent = "Importing…";
	try {
		const result = await api("POST", "/api/servers/import", { servers, groups: doc.groups, mode });
		await actions.refreshOverview();
		render();
		const errors = result.results.filter((item) => item.error);
		msg.className = errors.length ? "hint error" : "hint";
		msg.textContent = `Imported ${result.added}${result.removed ? `, removed ${result.removed}` : ""}${result.skipped ? `, skipped ${result.skipped}` : ""}.`
			+ (errors.length ? " " + errors.slice(0, 3).map((item) => `${item.name}: ${item.error}`).join("; ") : "");
		if (!errors.length) setTimeout(() => srvImportDialog.close(), 1000);
	} catch (error) { msg.className = "hint error"; msg.textContent = error.message; }
	finally { $("#srv-import-go").disabled = false; }
});