import { defineConfig } from "@playwright/test";

// The page runs against tests/mock-server.mjs: a fake AI endpoint and a fake ssh-terminal.
// PW_CHANNEL=chrome uses the installed Chrome instead of Playwright's own Chromium.
export default defineConfig({
  testDir: "tests",
  timeout: 60_000,
  fullyParallel: false,
  workers: 1,
  reporter: process.env.CI ? "github" : "list",
  use: { baseURL: "http://127.0.0.1:5599", ...(process.env.PW_CHANNEL && { channel: process.env.PW_CHANNEL }) },
  webServer: { command: "node tests/mock-server.mjs", url: "http://127.0.0.1:5599/log", reuseExistingServer: !process.env.CI },
});
