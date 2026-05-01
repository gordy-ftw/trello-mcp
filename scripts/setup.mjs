#!/usr/bin/env node
// Interactive setup for trello-mcp.
// Walks the user through getting an API key + token, writes the env file
// with mode 600, and prints the Claude Code config snippet.

import { createInterface } from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import { existsSync, mkdirSync, writeFileSync, chmodSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const distEntry = join(projectRoot, "dist", "index.js");

const envDir = join(homedir(), ".config", "trello-mcp");
const envFile = join(envDir, ".env");

const rl = createInterface({ input, output });
const ask = (q) => rl.question(q);

function banner(title) {
  console.log("\n\x1b[1m" + title + "\x1b[0m\n" + "─".repeat(title.length) + "\n");
}

async function main() {
  banner("trello-mcp setup");
  console.log("This walks you through:");
  console.log("  1. Getting a Trello API key + token");
  console.log("  2. Writing them to ~/.config/trello-mcp/.env (mode 600)");
  console.log("  3. Printing the Claude Code config snippet to add to ~/.claude.json\n");

  // -------- API key --------
  banner("Step 1: API key");
  console.log("Open this in your browser and create a Power-Up if you don't have one:");
  console.log("\n  https://trello.com/power-ups/admin\n");
  console.log("  • New → name 'My Claude MCP', any iframe URL (e.g. https://example.com)");
  console.log("  • Open the Power-Up → 'API Key' tab → 'Generate a new API Key'");
  console.log("  • Copy the API Key (32 hex chars)\n");
  const apiKey = (await ask("Paste API Key: ")).trim();
  if (!/^[a-f0-9]{32}$/i.test(apiKey)) {
    console.warn("\n[!] That doesn't look like a 32-char hex API key. Continuing anyway.");
  }

  // -------- Token --------
  banner("Step 2: Token");
  const authUrl = `https://trello.com/1/authorize?expiration=30days&scope=read,write&response_type=token&name=ClaudeMCP&key=${apiKey}`;
  console.log("Open this URL to authorize a token (30-day expiry, read+write):\n");
  console.log("  " + authUrl + "\n");
  console.log("  • Click 'Allow'");
  console.log("  • Copy the token shown on the next page\n");
  const apiToken = (await ask("Paste Token: ")).trim();
  if (apiToken.length < 40) {
    console.warn("\n[!] That doesn't look like a real token (too short). Continuing anyway.");
  }

  // -------- Write env file --------
  banner("Step 3: Save credentials");
  if (!existsSync(envDir)) mkdirSync(envDir, { recursive: true });
  if (existsSync(envFile)) {
    const ans = (await ask(`${envFile} already exists. Overwrite? [y/N] `)).trim().toLowerCase();
    if (ans !== "y" && ans !== "yes") {
      console.log("Aborted. No changes made.");
      rl.close();
      return;
    }
  }
  writeFileSync(
    envFile,
    `TRELLO_API_KEY=${apiKey}\nTRELLO_TOKEN=${apiToken}\n`,
    { mode: 0o600 },
  );
  chmodSync(envFile, 0o600);
  const st = statSync(envFile);
  console.log(`Wrote ${envFile} (mode ${(st.mode & 0o777).toString(8)})`);

  // -------- Smoke test --------
  banner("Step 4: Smoke test");
  process.stdout.write("Hitting GET /members/me ... ");
  try {
    const url = new URL("https://api.trello.com/1/members/me");
    url.searchParams.set("key", apiKey);
    url.searchParams.set("token", apiToken);
    url.searchParams.set("fields", "username,fullName");
    const res = await fetch(url);
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${await res.text()}`);
    const me = await res.json();
    console.log(`OK — authenticated as @${me.username} (${me.fullName})`);
  } catch (err) {
    console.error(`FAIL — ${err.message}`);
    console.error("Check your key/token, then re-run this script.");
    rl.close();
    process.exit(1);
  }

  // -------- Claude Code wiring --------
  banner("Step 5: Wire into Claude Code");
  const snippet = {
    trello: {
      command: "node",
      args: [distEntry],
      env: { TRELLO_ENV_FILE: envFile },
    },
  };
  console.log("Add this under \"mcpServers\" in ~/.claude.json:\n");
  console.log("  " + JSON.stringify(snippet, null, 2).split("\n").join("\n  ") + "\n");
  console.log("Then restart Claude Code. Try: \"list my Trello boards\".\n");
  console.log("To rotate the token later: re-run `npm run setup` or edit " + envFile + ".");

  rl.close();
}

main().catch((err) => {
  console.error("Setup failed:", err);
  rl.close();
  process.exit(1);
});
