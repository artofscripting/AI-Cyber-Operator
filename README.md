# AI Cyber Operator

A single-file browser console for the [ssh-terminal MCP server](https://github.com/artofscripting/ssh-terminal-mcp/releases/): set your servers up once, then ask an AI in plain language to update them, deploy to them, or work out what is wrong. It runs commands over SSH through ssh-terminal while you watch every command and its output.

**Try it:** https://artofscripting.github.io/AI-Cyber-Operator/ (or download `standalone.html` from the [latest release](https://github.com/artofscripting/AI-Cyber-Operator/releases/latest) and open it).

## What you need

- **[ssh-terminal-mcp](https://github.com/artofscripting/ssh-terminal-mcp/releases/)** (Windows installer available). It serves HTTPS with a self-signed certificate at `https://127.0.0.1:5500/mcp`, which your browser has to trust once: open `https://127.0.0.1:5500/docs`, choose **Advanced**, then **Proceed** (or add its certificate to your trusted root certificates). ssh-terminal must also allow the page's origin (CORS).
- **An AI endpoint with tool calling** that accepts requests from a browser (CORS). Under Settings, **Start from** fills it in for the Anthropic API, Amazon Bedrock (Bedrock API key), Google Vertex AI through a gateway, a company gateway, or a local model server.

## Features

- **Several chats at once**, each with its own ssh-terminal session, a running token count, and **Compress** / **Clear context**.
- **MCP servers you add** (for example [GraphMCP](https://github.com/artofscripting/GraphMCP/releases/) for charts) load into a chat only when the AI needs them.
- **Import** servers from JSON, straight into ssh-terminal; **Load from ssh-terminal** brings in its existing profiles.

## Your data

- **Server credentials are never stored in the browser.** Passwords, keys and passphrases go to ssh-terminal, which keeps them. Exports contain no credentials and no keys.
- **Passphrase encryption** (Settings, Data protection) encrypts everything the page stores (keys, tokens, servers, chats) with AES-GCM; the page asks for the passphrase when it opens.
- **Secret masking**: passwords, keys and tokens in command output are masked before they are kept or sent to the AI.
- **Retention**: chats not used for a set number of days are deleted.
- **Content-Security-Policy** in the page: only its own script runs.

## Host it yourself over HTTPS

```bash
docker compose up -d --build     # https://localhost:8443 (self-signed until you add your certificate)
```

Put `tls.crt` and `tls.key` in the `certs` volume for your own certificate. `deploy/ai-cyber-operator-standalone.service` starts it at boot.

## Development

```bash
npm ci
npm test                       # checks the page's CSP, then runs the browser tests (Playwright)
PW_CHANNEL=chrome npm test     # use your installed Chrome
node tools/csp.mjs             # after changing the page's script: update its CSP hash
```

The tests run the page against `tests/mock-server.mjs`, a fake AI endpoint and a fake ssh-terminal.

## License

Apache License 2.0; see [LICENSE](LICENSE) and [NOTICE](NOTICE). Security reports: see [SECURITY.md](SECURITY.md).
