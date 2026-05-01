# trello-mcp

A small, self-built [MCP](https://modelcontextprotocol.io) server that lets
Claude Code (and any other MCP client) work with your Trello boards: read
boards/cards/lists, create and move cards, update fields, comment, assign,
label, archive, manage checklists, attach URLs, and more — **30 tools** total.

**No third-party MCP packages, no SaaS in the middle.** It's a thin wrapper
around the Trello REST API. Your API key + token live on your machine, in a
`chmod 600` file outside the repo. The server runs as a local subprocess
spawned by Claude Code; it doesn't open any network ports of its own.

---

## Quick start

```bash
git clone https://github.com/gordy-ftw/trello-mcp.git
cd trello-mcp
npm install              # builds via "prepare" hook
npm run setup            # interactive: get API key/token + write env file
npm run doctor           # verify everything works
```

`npm run setup` will:

1. Walk you through getting a Trello API key and a 30-day token
2. Write `~/.config/trello-mcp/.env` with mode `600`
3. Hit the Trello API to confirm the credentials work
4. Print the JSON snippet to add to your `~/.claude.json`

After that, restart Claude Code and ask it to *"list my Trello boards"*.

---

## Manual setup (if you'd rather not run the script)

### 1. Create a Power-Up to get an API key

Go to <https://trello.com/power-ups/admin> in a browser logged into the
Trello account whose boards you want the agent to access.

- Click **New** → name it anything (e.g. `My Claude MCP`)
- For "iframe connector URL" enter anything (e.g. `https://example.com`) — you
  are **not** publishing a real Power-Up; this is just the container Trello
  requires before it will issue you an API key
- Save → open the Power-Up → **API Key** tab → **Generate a new API Key**
- Copy the 32-character key

> The API key alone is harmless and effectively public. The *token* (next
> step) is what carries permissions, and that one is sensitive.

### 2. Generate a token

Recommended: visit this URL with your key substituted in. It scopes a token
to read+write with a 30-day expiry, so a leaked token can't live forever.

```
https://trello.com/1/authorize?expiration=30days&scope=read,write&response_type=token&name=ClaudeMCP&key=YOUR_API_KEY
```

Click **Allow** → copy the token from the next page.

(Alternatively, click the hyperlinked **Token** word next to the key on the
API Key tab — that produces a token that never expires.)

### 3. Save the credentials

```bash
mkdir -p ~/.config/trello-mcp
cat > ~/.config/trello-mcp/.env <<'EOF'
TRELLO_API_KEY=...your-key...
TRELLO_TOKEN=...your-token...
EOF
chmod 600 ~/.config/trello-mcp/.env
```

### 4. Build

```bash
npm install
npm run build      # → dist/index.js
```

### 5. Wire into Claude Code

Add this under `mcpServers` in `~/.claude.json`. Replace the path with
wherever you cloned the repo.

```json
"trello": {
  "command": "node",
  "args": ["/absolute/path/to/trello-mcp/dist/index.js"],
  "env": {
    "TRELLO_ENV_FILE": "/home/YOU/.config/trello-mcp/.env"
  }
}
```

Restart Claude Code. Ask it to list your boards to confirm.

---

## Tool reference

All 30 tools accept and return JSON; details and arg schemas are in
[`src/index.ts`](src/index.ts).

### Read

- `trello_list_boards` — boards visible to you
- `trello_list_cards` — cards on a board (with list names resolved)
- `trello_list_board_members` — member ids/usernames
- `trello_list_board_labels` — label ids/names/colors
- `trello_list_card_checklists` — checklists + items on a card
- `trello_list_board_custom_fields` — custom field definitions

### Cards

- `trello_create_card` (name, list, optional desc/due/members/labels)
- `trello_update_card` (any of: name, desc, due, list, archived)
- `trello_move_card`
- `trello_archive_card` *(reversible — prefer this)*
- `trello_delete_card` *(permanent — no undo)*
- `trello_add_comment`
- `trello_add_url_attachment`
- `trello_remove_attachment`

### Members & labels

- `trello_assign_member` / `trello_unassign_member`
- `trello_add_label` / `trello_remove_label`
- `trello_create_label` / `trello_delete_label`

### Lists

- `trello_create_list` / `trello_archive_list`

### Boards

- `trello_create_board` / `trello_close_board`

### Checklists

- `trello_create_checklist` / `trello_delete_checklist`
- `trello_add_check_item` / `trello_update_check_item` / `trello_remove_check_item`

### Custom fields

- `trello_set_custom_field` (text/number/date/checkbox/list value)

Not implemented (yet): file-upload attachments (multipart), webhooks, the
`/search` endpoint, enterprise admin endpoints. PRs welcome.

---

## Security notes

- **The token is bearer auth.** Anyone with it can do everything you can do
  on every board you can see. Treat it like a password.
- **Use a 30-day token** (or less) when possible. Rotate it periodically.
- **The env file is `chmod 600`** by `setup.mjs` — only your user can read it.
  Don't put it in your project directory; the bundled `.gitignore` defensively
  blocks `.env` either way.
- **Never paste the token into a chat session** with an LLM, including this
  one. The `setup.mjs` script reads it from your terminal directly.
- **Revoke a leaked token** immediately at
  <https://trello.com/my/account> → Applications.

---

## Rotating the token

```bash
# 1. Revoke the old one at https://trello.com/my/account → Applications
# 2. Re-run setup; it'll prompt for a fresh token and overwrite the env file:
npm run setup
# 3. Restart Claude Code (the MCP server is spawned per-session and reads
#    the env file at start-up).
```

Or edit `~/.config/trello-mcp/.env` directly if you already have a new token.

---

## Troubleshooting

- **`npm run doctor` fails with HTTP 401** → token is wrong, expired, or
  revoked. Re-run `npm run setup`.
- **Claude Code says "no MCP server named trello"** → you didn't restart
  after editing `~/.claude.json`, or the path in `args` is wrong / not built
  (run `npm run build`).
- **Tools list is empty / stale** → Claude Code caches MCP tool lists per
  session; restart.
- **A workspace/board doesn't show up** → the token is bound to *your* user.
  If you can see the board on trello.com but the agent can't, it's a token
  scope issue: re-authorize with `scope=read,write,account`.

---

## For AI agents helping a user set this up

If you're an agent reading this to help a user install:

1. Check Node ≥ 20 is available (`node --version`).
2. **Do not ask the user to paste the token into the chat.** Instead, run
   `npm run setup` interactively and let them type it directly into the
   terminal where it never enters your context window. If they paste it
   anyway, treat it as compromised — finish setup, then prompt them to
   rotate it via `npm run setup` again.
3. After setup, run `npm run doctor` to verify.
4. Edit `~/.claude.json` to add the `mcpServers.trello` entry — preserve all
   existing keys (use a JSON parser, not string concatenation).
5. Tell the user to restart Claude Code; you can't make that happen yourself.
6. After restart, the first thing to call is `trello_list_boards` (read-only,
   safe) — that confirms the wiring end-to-end.

---

## License

MIT. See [LICENSE](LICENSE).
