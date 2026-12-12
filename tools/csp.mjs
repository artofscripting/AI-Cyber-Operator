#!/usr/bin/env node
// Keep the Content-Security-Policy in standalone.html in step with its script.
//   node tools/csp.mjs           update the <meta> policy with the script's current hash
//   node tools/csp.mjs --check   exit 1 if the policy does not match the script (CI runs this)
//
// The policy sits in the page itself, so it applies wherever the page is served, GitHub Pages
// included (which cannot send headers). It allows only this page's own script, by its SHA-256.
import { createHash } from "node:crypto";
import fs from "node:fs";

const FILE = new URL("../standalone.html", import.meta.url);
// Browsers turn CRLF into LF before hashing, so the hash is computed the same way.
const html = fs.readFileSync(FILE, "utf8").replace(/\r\n/g, "\n");
const scripts = [...html.matchAll(/<script type="module">([\s\S]*?)<\/script>/g)];
if (scripts.length !== 1) throw new Error(`Expected one inline module script, found ${scripts.length}.`);
const hash = createHash("sha256").update(scripts[0][1], "utf8").digest("base64");

// The page talks to AI endpoints, ssh-terminal and MCP servers you choose, so connections,
// images and frames (interactive charts) may go anywhere; scripts may not.
const policy = [
  "default-src 'none'",
  `script-src 'sha256-${hash}'`,
  "style-src 'unsafe-inline'",
  "img-src * data: blob:",
  "connect-src *",
  "frame-src *",
  "base-uri 'none'",
  "form-action 'none'",
  "object-src 'none'",
].join("; ");
const meta = `<meta http-equiv="Content-Security-Policy" content="${policy}">`;
const existing = html.match(/<meta http-equiv="Content-Security-Policy" content="[^"]*">/)?.[0];

if (process.argv.includes("--check")) {
  if (existing !== meta) {
    console.error("standalone.html: the Content-Security-Policy does not match the script. Run: node tools/csp.mjs");
    process.exit(1);
  }
  console.log("Content-Security-Policy matches the script.");
} else {
  const next = existing ? html.replace(existing, meta) : html.replace('<meta charset="utf-8">', `<meta charset="utf-8">\n${meta}`);
  fs.writeFileSync(FILE, next);
  console.log(`Updated the policy: script-src 'sha256-${hash}'`);
}
