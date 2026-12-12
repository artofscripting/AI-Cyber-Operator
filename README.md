# AI Cyber Operator

A web console for the [ssh-terminal MCP server](https://github.com/artofscripting/ssh-terminal-mcp/releases/). Set your servers up once, then ask Claude in plain language to update them, deploy to them, or work out what is wrong. Claude does the work over SSH while you watch every command and its output.

## Run it

```bash
npm install
npm start          # http://localhost:5555, also reachable from your network
```

The ssh-terminal MCP server must be running (by default at `http://127.0.0.1:5500/mcp`) on the same computer. Download it from [ssh-terminal-mcp releases](https://github.com/artofscripting/ssh-terminal-mcp/releases/) (there is a Windows installer); once it runs, its docs are at `http://127.0.0.1:5500/docs`.

Settings live in `.env` (copy `.env.example`):

| Setting | Default | What it does |
|---|---|---|
| `ANTHROPIC_API_KEY` | | Key for the Claude API |
| `CSM_MODEL` | `claude-opus-5-5` | Model Claude runs on |
| `CSM_EFFORT` | `high` | How hard Claude thinks: `low`, `medium`, `high`, `xhigh`, `max` |
| `CSM_MCP_URL` | `http://127.0.0.1:5500/mcp` | Where ssh-terminal listens |
| `CSM_MCP_KEY` | *(from `~/.ssh-terminal-mcp/api-key`)* | Bearer token for ssh-terminal; set to override the key file |
| `CSM_HOST` / `CSM_PORT` | `0.0.0.0` / `5555` | Where this console listens |
| `CSM_PASSWORD` | | If set, the console asks for this password (any username) |
| `CSM_CLEAR_TOOL_RESULTS_AT` | `80000` | Once a chat's context passes this many tokens, old command output is cleared from what Claude sees |
| `CSM_COMPACT_AT` | `200000` | Once it passes this many (50,000 at least), the earlier part of the chat is summarized |

**Set `CSM_PASSWORD` if anyone else can reach the port.** Whoever can open the console can run commands on every server you have added, and spend your API credit.

## What is in the console

**Sidebar**

- **Servers** are ssh-terminal's saved host profiles. Add one by hand or import from `~/.ssh/config`. Sign in with a password, a key file, a pasted key, or the SSH agent. Passwords and key passphrases go to ssh-terminal's encrypted vault unless you choose otherwise. A server can be reached through one or more jump hosts, and under Advanced you choose how its host key is checked and which remote shell it uses.
- **Test** connects, identifies the system, and disconnects. If the server's host key is new or has changed, you see the fingerprint and decide whether to trust it.
- **Open connections** lists live SSH connections with their shells and port forwards. From here you can open a shell, forward a port (to the server, from the server, or a SOCKS proxy), reconnect, reboot, or disconnect.
- Tick servers to make them the **targets** of your next message.
- **What Claude knows about this server**, in the server dialog, is the console's notes on that server. Claude adds facts as it learns them (what runs there, where things live, quirks) and reads them in every later chat and run about the server, so it doesn't rediscover them each time. You can correct or delete anything there.

**Chat** is where you ask Claude for work. Tool calls appear as cards: the command, which server, how long it took, and the output, live while it runs. **Stop** ends Claude's turn; a command already sent keeps running on the server.

- **Plan first.** With this switch on, Claude looks around with read-only commands, then shows you a plan: the steps, which server each touches, the risky ones, how it will check the result and how it would roll back. Approve it, or send it back with a note. Nothing changes before you approve. Until then, a command that looks like a change waits for your click. That check is a list of patterns (package installs, service restarts, file writes, `>` redirects and so on), so it is a safety net under Claude's instructions, not a guarantee.
- **File changes you can undo.** Claude changes text files (configs, unit files, scripts) through its own edit tool instead of `sed -i` or `tee`. The card shows a diff of exactly what changed, and **Undo this change** puts the previous version back. If the file has changed again since, undo warns you first. With **Ask before changes** on, you approve the diff itself. This covers Linux and Unix servers and text files up to 256 KB; changes Claude makes with other commands are not tracked.
- **Long chats.** As a chat grows, old command output is cleared from what Claude sees (the most recent results stay), and a very long chat is summarized so Claude can keep going. The full transcript stays on your screen. The chat header shows the tokens used so far and how much Claude is holding in its context right now.

**Servers** provides a searchable directory, group membership, tags, bulk enrollment and connection tests. Select servers to add or remove a tag, add them to a group or start a run. Filter by tag, then select the matching servers to run a task on them. Tags are independent of groups. Bulk enrollment uses shared sign-in settings.

**Runs** assigns the same task to an agent for each selected server or group. The default canary runs one server and pauses for review. Set the concurrency and failure threshold before starting, then inspect each result or transcript, approve individual requests, pause, stop, resume or retry unfinished servers. Stopping cannot guarantee that a command already sent has stopped remotely. Runs can incur substantial API and server load; start with a small concurrency.

Runs instruct each agent to work on its assigned server, but this is not an enforced security boundary. Review sensitive actions and use appropriately restricted SSH credentials.

**Terminal** is a real terminal in the browser. Open a shell on any server, or attach to a shell Claude has open to watch it or take over.

**Recordings** shows ssh-terminal's transcripts of every shell: what was typed and what came back.

**Security** holds the destructive-command guard (on/off, plus phrases to always allow or always hold back), the list of trusted host keys, and the secret vault.

## Standalone version

`standalone.html` is the same idea in one file with no backend: it keeps servers in the browser and talks to your AI endpoint and to ssh-terminal directly. The app serves it at `/standalone` (for example `http://localhost:5555/standalone`), behind the same password. Set the AI endpoint and ssh-terminal's URL and token under Settings; both are required. ssh-terminal must allow the page's origin (CORS).

The AI connects to servers by their ssh-terminal profile name, so **Import JSON** also adds the imported servers to ssh-terminal (untick it to keep them in the page only). Profiles are created or updated by name with what is in the file, including the jump host, host key checking, remote shell and vault or environment references that the server console exports. Nothing is ever removed from ssh-terminal, even with "Replace all servers". Servers without a username are not added, since ssh-terminal needs one; the dialog lists any server it could not add and why.

Under Settings → MCP servers you can give the AI other MCP servers' tools as well. A suggestion: [GraphMCP](https://github.com/artofscripting/GraphMCP/releases/) draws charts, diagrams, maps and dashboards as PNG, SVG or interactive HTML, and the chat shows them inline. Like ssh-terminal, it must allow the page's origin (CORS).

Every request to the AI carries the definitions of every tool it is given, and an MCP server's can be large: GraphMCP's alone are about 35,000 tokens. So an added MCP server is set to **load on demand**. A chat starts with one small tool that lists the server's tools, and the AI loads the full set into that chat only when the work needs it, for example when you ask for a chart. Compress and Clear context unload them again. Untick "Load on demand" on a server to give every chat its tools from the start. **Test** shows how many tokens a server's tool definitions take, and the tooltip on a chat's context count shows where its tokens go.

Chats are tabs above the transcript. **+ New chat** starts another one, and a chat keeps working while you look at a different one: each has its own connection to ssh-terminal, so a slow command in one does not hold up the others. A tab shows a spinner while its chat works and a dot when it finished in the background. Double-click a tab to rename it; × deletes the chat.

Under the tabs, **Context** shows how many tokens the AI holds for the chat: the count the endpoint reported with its last reply plus an estimate of what was added since (marked ≈), or an estimate alone if the endpoint reports none. Enter the model's context window under Settings to also see how full it is. **Compress** has the AI write a summary and continue from that instead of the full history. **Clear context** makes the AI forget the chat so far. In both cases the transcript stays on screen, dimmed above the line.

## On a phone

The console works on a phone or narrow window. There are tabs at the bottom (Chat, Servers, Runs, Terminal, More), and the ☰ button opens your servers and chats. The chat's switches (Plan first, Ask before changes, Allow reboots) are behind the button at the top right, which also shows which of them are on. When Claude is waiting for you, a bar above the message box lets you approve or skip without scrolling. Servers show as cards; tap one to edit it. Runs and recordings open as a list, then a page for each item. In the Terminal, a row of keys gives you Esc, Tab, Ctrl, the arrows and a text size control, which phone keyboards lack. Forms slide up from the bottom with their buttons always in reach.

Every view and chat has its own address (`#/chat/<id>`, `#/runs/<id>`, `#/servers`, …), so links and reloads land in the right place. The phone's Back gesture closes whatever is open first, then steps back through the app.

## What Claude may do without asking

By default Claude runs commands and changes files on its own. Three things always wait for your click, whatever the setting:

- a command ssh-terminal's guard flagged as destructive (`rm -rf`, shutdown, and so on) that Claude wants to run anyway, and any reboot (unless you turn on **Allow reboots**);
- trusting a server's host key, or changing how it is checked;
- connecting to a server that is not one of your saved profiles.

Turn on **Ask before changes** to approve every command and file change, or **Plan first** to approve a plan instead.

Claude also keeps the per-server notes on its own (they are this console's notes, not anything on the server).

Claude is deliberately not given the tools that manage your setup: server profiles and their credentials, the vault, the guard's settings, SSH config import, and port forwards. You do those in the console. Credentials never pass through the model. The list of tools Claude may use is an allow-list in `src/agent.js`; a tool added to ssh-terminal later stays out of Claude's hands until it is added there.

## Where things are kept

- Chats are saved as JSON under `data/chats/`, so they survive a restart. They contain command output, which can include whatever was on your servers' screens.
- Groups, test results and run transcripts are saved under `data/` (or `CSM_DATA_DIR`). Run transcripts can also contain sensitive command output.
- Notes about servers are Markdown files under `data/notes/`, one per server. They are deleted when you remove the server.
- Every file change Claude makes through its edit tool is kept under `data/changes/`, with the file's content before and after. These hold whatever was in those files: treat them like the files themselves.
- Server profiles, the vault, trusted host keys and recordings belong to ssh-terminal and live in `~/.ssh-terminal-mcp/`.

## Layout

```
server.js            HTTP server: access control, chat routes, static files
src/agent.js         Claude's loop: system prompt, tool allow-list, approval rules, streaming
src/ops.js           Everything you do directly from the UI (profiles, terminal, forwards, vault, …)
src/mcp.js           Client for the ssh-terminal MCP server
src/conversations.js Chat state, live updates to the browser, saving to disk
src/notes.js         Per-server notes
src/changes.js       File edits with backups, diffs and undo
src/plan.js          Plan first: which commands look like changes
public/              The browser client (no build step); public/diff.js is shared with the server
```

Run the tests with `npm test`. The file-change test runs its shell scripts in a local `sh` (Git Bash on Windows) and is skipped where there is none.
