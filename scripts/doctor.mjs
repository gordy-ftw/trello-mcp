#!/usr/bin/env node
// Quick health check: verify env file is present, secure, and the credentials work.

import { existsSync, statSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const envFile = process.env.TRELLO_ENV_FILE || join(homedir(), ".config", "trello-mcp", ".env");

let failed = 0;
const ok = (msg) => console.log(`  \x1b[32m✓\x1b[0m ${msg}`);
const warn = (msg) => console.log(`  \x1b[33m!\x1b[0m ${msg}`);
const bad = (msg) => {
  console.log(`  \x1b[31m✗\x1b[0m ${msg}`);
  failed++;
};

console.log("\ntrello-mcp doctor\n─────────────────\n");

console.log("Env file:");
if (!existsSync(envFile)) {
  bad(`Missing: ${envFile}`);
  console.log("\nRun: npm run setup");
  process.exit(1);
}
ok(`Found: ${envFile}`);
const mode = statSync(envFile).mode & 0o777;
if (mode !== 0o600) {
  warn(`Mode is ${mode.toString(8)} — expected 600. Fix with: chmod 600 ${envFile}`);
} else {
  ok("Mode 600 (owner-only)");
}

const env = {};
for (const line of readFileSync(envFile, "utf8").split("\n")) {
  const m = line.match(/^\s*([A-Z_][A-Z0-9_]*)\s*=\s*(.*?)\s*$/);
  if (m) env[m[1]] = m[2];
}
console.log("\nCredentials:");
if (!env.TRELLO_API_KEY) bad("TRELLO_API_KEY missing");
else if (!/^[a-f0-9]{32}$/i.test(env.TRELLO_API_KEY)) warn(`TRELLO_API_KEY shape unusual (got ${env.TRELLO_API_KEY.length} chars)`);
else ok(`TRELLO_API_KEY present (${env.TRELLO_API_KEY.slice(0, 4)}…${env.TRELLO_API_KEY.slice(-4)})`);

if (!env.TRELLO_TOKEN) bad("TRELLO_TOKEN missing");
else if (env.TRELLO_TOKEN.length < 40) warn(`TRELLO_TOKEN looks short (${env.TRELLO_TOKEN.length} chars)`);
else ok(`TRELLO_TOKEN present (${env.TRELLO_TOKEN.length} chars)`);

if (failed) process.exit(1);

console.log("\nLive auth check:");
const url = new URL("https://api.trello.com/1/members/me");
url.searchParams.set("key", env.TRELLO_API_KEY);
url.searchParams.set("token", env.TRELLO_TOKEN);
url.searchParams.set("fields", "username,fullName");
try {
  const res = await fetch(url);
  if (!res.ok) {
    bad(`HTTP ${res.status} — ${await res.text()}`);
    console.log("\nLikely: token revoked or expired. Run: npm run setup");
    process.exit(1);
  }
  const me = await res.json();
  ok(`Authenticated as @${me.username} (${me.fullName})`);
} catch (err) {
  bad(`Network error: ${err.message}`);
  process.exit(1);
}

console.log("\nAll good. The MCP server is ready to launch from Claude Code.");
