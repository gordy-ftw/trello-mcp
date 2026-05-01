#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

function loadCreds(): { key: string; token: string } {
  const envFile = process.env.TRELLO_ENV_FILE;
  if (envFile) {
    const text = readFileSync(envFile, "utf8");
    for (const line of text.split("\n")) {
      const m = line.match(/^\s*([A-Z_][A-Z0-9_]*)\s*=\s*(.*?)\s*$/);
      if (m && !process.env[m[1]]) process.env[m[1]] = m[2];
    }
  }
  const key = process.env.TRELLO_API_KEY;
  const token = process.env.TRELLO_TOKEN;
  if (!key || !token) {
    console.error(
      "trello-mcp: missing TRELLO_API_KEY or TRELLO_TOKEN. Set them in the env file pointed to by TRELLO_ENV_FILE.",
    );
    process.exit(1);
  }
  return { key, token };
}

const { key, token } = loadCreds();
const BASE = "https://api.trello.com/1";

async function trelloFetch(
  path: string,
  init: {
    method?: string;
    query?: Record<string, string>;
    headers?: Record<string, string>;
    body?: string;
    json?: unknown;
  } = {},
): Promise<unknown> {
  const method = init.method ?? "GET";
  const url = new URL(BASE + path);
  // Auth always rides in the URL.
  url.searchParams.set("key", key);
  url.searchParams.set("token", token);

  const headers: Record<string, string> = { Accept: "application/json", ...(init.headers ?? {}) };
  let body = init.body;

  if (init.json !== undefined) {
    // Caller explicitly wants a JSON body; query params (if any) still go in the URL.
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(init.json);
    for (const [k, v] of Object.entries(init.query ?? {})) {
      url.searchParams.set(k, v);
    }
  } else if ((method === "POST" || method === "PUT") && init.query && Object.keys(init.query).length > 0) {
    // For write methods, send the params as a JSON body. Avoids the Cloudfront
    // URI-too-long ceiling that bites long descriptions / comments.
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(init.query);
  } else {
    // GET / DELETE / no params: query stays on the URL.
    for (const [k, v] of Object.entries(init.query ?? {})) {
      url.searchParams.set(k, v);
    }
  }

  const res = await fetch(url, { method, headers, body });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`Trello ${res.status} on ${method} ${path}: ${text}`);
  }
  return text ? JSON.parse(text) : null;
}

const txt = (s: string) => ({ content: [{ type: "text" as const, text: s }] });
const json = (v: unknown) => txt(JSON.stringify(v, null, 2));

const server = new McpServer({ name: "trello-mcp", version: "0.5.0" });

// ---------- read: boards / cards / members / labels ----------

server.tool(
  "trello_list_boards",
  "List open Trello boards visible to the authenticated user. Returns {id, name} per board.",
  {},
  async () => {
    const boards = (await trelloFetch("/members/me/boards", {
      query: { fields: "id,name,closed" },
    })) as Array<{ id: string; name: string; closed: boolean }>;
    return json(boards.filter((b) => !b.closed).map((b) => ({ id: b.id, name: b.name })));
  },
);

server.tool(
  "trello_list_cards",
  "List open cards on a board with their list names resolved. Returns {lists, cards}.",
  { boardId: z.string().describe("Trello board id") },
  async ({ boardId }) => {
    const [cards, lists] = (await Promise.all([
      trelloFetch(`/boards/${boardId}/cards`, {
        query: { fields: "id,name,desc,idList,closed,url,due,idMembers,idLabels" },
      }),
      trelloFetch(`/boards/${boardId}/lists`, { query: { fields: "id,name" } }),
    ])) as [
      Array<{
        id: string;
        name: string;
        desc: string;
        idList: string;
        closed: boolean;
        url: string;
        due: string | null;
        idMembers: string[];
        idLabels: string[];
      }>,
      Array<{ id: string; name: string }>,
    ];
    const listById = new Map(lists.map((l) => [l.id, l.name]));
    const out = cards
      .filter((c) => !c.closed)
      .map((c) => ({
        id: c.id,
        name: c.name,
        list: listById.get(c.idList) ?? c.idList,
        idList: c.idList,
        desc: c.desc || undefined,
        due: c.due || undefined,
        idMembers: c.idMembers.length ? c.idMembers : undefined,
        idLabels: c.idLabels.length ? c.idLabels : undefined,
        url: c.url,
      }));
    return json({ lists, cards: out });
  },
);

server.tool(
  "trello_list_board_members",
  "List members of a board. Returns {id, fullName, username} per member. Use these ids with trello_assign_member.",
  { boardId: z.string().describe("Trello board id") },
  async ({ boardId }) => {
    const members = (await trelloFetch(`/boards/${boardId}/members`, {
      query: { fields: "id,fullName,username" },
    })) as Array<{ id: string; fullName: string; username: string }>;
    return json(members);
  },
);

server.tool(
  "trello_list_board_labels",
  "List labels defined on a board. Returns {id, name, color} per label. Use these ids with trello_add_label.",
  { boardId: z.string().describe("Trello board id") },
  async ({ boardId }) => {
    const labels = (await trelloFetch(`/boards/${boardId}/labels`, {
      query: { fields: "id,name,color", limit: "1000" },
    })) as Array<{ id: string; name: string; color: string }>;
    return json(labels);
  },
);

// ---------- write: card lifecycle ----------

server.tool(
  "trello_create_card",
  "Create a new card. Optionally pre-assign members, labels, and a due date.",
  {
    idList: z.string().describe("Target list id"),
    name: z.string().describe("Card title"),
    desc: z.string().optional().describe("Markdown description"),
    due: z.string().optional().describe("Due date as ISO 8601 string (e.g. 2026-05-15T17:00:00Z)"),
    idMembers: z.array(z.string()).optional().describe("Member ids to assign"),
    idLabels: z.array(z.string()).optional().describe("Label ids to apply"),
  },
  async ({ idList, name, desc, due, idMembers, idLabels }) => {
    const query: Record<string, string> = { idList, name };
    if (desc) query.desc = desc;
    if (due) query.due = due;
    if (idMembers && idMembers.length) query.idMembers = idMembers.join(",");
    if (idLabels && idLabels.length) query.idLabels = idLabels.join(",");
    const card = (await trelloFetch("/cards", { method: "POST", query })) as {
      id: string;
      name: string;
      url: string;
    };
    return txt(`Created card ${card.id}: ${card.name}\n${card.url}`);
  },
);

server.tool(
  "trello_update_card",
  "Update fields on a card. Provide only the fields you want to change. Use trello_move_card or pass idList here to move; closed:true archives.",
  {
    cardId: z.string().describe("Card id"),
    name: z.string().optional(),
    desc: z.string().optional(),
    due: z.string().nullable().optional().describe("ISO 8601 date, or null to clear"),
    idList: z.string().optional().describe("Move to list"),
    closed: z.boolean().optional().describe("true to archive, false to restore"),
  },
  async ({ cardId, name, desc, due, idList, closed }) => {
    const query: Record<string, string> = {};
    if (name !== undefined) query.name = name;
    if (desc !== undefined) query.desc = desc;
    if (due !== undefined) query.due = due === null ? "" : due;
    if (idList !== undefined) query.idList = idList;
    if (closed !== undefined) query.closed = String(closed);
    if (!Object.keys(query).length) {
      return txt("No fields provided; nothing changed.");
    }
    const card = (await trelloFetch(`/cards/${cardId}`, { method: "PUT", query })) as {
      id: string;
      name: string;
      url: string;
    };
    return txt(`Updated card ${card.id}: ${card.name}\n${card.url}`);
  },
);

server.tool(
  "trello_move_card",
  "Move a card to a different list. (Equivalent to trello_update_card with only idList set.)",
  {
    cardId: z.string().describe("Card id"),
    idList: z.string().describe("Target list id"),
  },
  async ({ cardId, idList }) => {
    const card = (await trelloFetch(`/cards/${cardId}`, {
      method: "PUT",
      query: { idList },
    })) as { id: string; name: string; idList: string; url: string };
    return txt(`Moved card ${card.id} (${card.name}) to list ${card.idList}\n${card.url}`);
  },
);

server.tool(
  "trello_archive_card",
  "Archive a card (reversible — Trello calls this 'closed'). Prefer this over deletion.",
  { cardId: z.string().describe("Card id") },
  async ({ cardId }) => {
    const card = (await trelloFetch(`/cards/${cardId}`, {
      method: "PUT",
      query: { closed: "true" },
    })) as { id: string; name: string; url: string };
    return txt(`Archived card ${card.id}: ${card.name}\n${card.url}`);
  },
);

// ---------- write: comments / members / labels ----------

server.tool(
  "trello_add_comment",
  "Post a comment on a card.",
  {
    cardId: z.string().describe("Card id"),
    text: z.string().describe("Comment text (markdown supported)"),
  },
  async ({ cardId, text: body }) => {
    const action = (await trelloFetch(`/cards/${cardId}/actions/comments`, {
      method: "POST",
      query: { text: body },
    })) as { id: string };
    return txt(`Posted comment ${action.id} on card ${cardId}.`);
  },
);

server.tool(
  "trello_assign_member",
  "Assign a member to a card. Find member ids via trello_list_board_members.",
  {
    cardId: z.string().describe("Card id"),
    memberId: z.string().describe("Member id"),
  },
  async ({ cardId, memberId }) => {
    await trelloFetch(`/cards/${cardId}/idMembers`, {
      method: "POST",
      query: { value: memberId },
    });
    return txt(`Assigned member ${memberId} to card ${cardId}.`);
  },
);

server.tool(
  "trello_unassign_member",
  "Remove a member from a card.",
  {
    cardId: z.string().describe("Card id"),
    memberId: z.string().describe("Member id"),
  },
  async ({ cardId, memberId }) => {
    await trelloFetch(`/cards/${cardId}/idMembers/${memberId}`, { method: "DELETE" });
    return txt(`Unassigned member ${memberId} from card ${cardId}.`);
  },
);

server.tool(
  "trello_add_label",
  "Add a label to a card. Find label ids via trello_list_board_labels.",
  {
    cardId: z.string().describe("Card id"),
    labelId: z.string().describe("Label id"),
  },
  async ({ cardId, labelId }) => {
    await trelloFetch(`/cards/${cardId}/idLabels`, {
      method: "POST",
      query: { value: labelId },
    });
    return txt(`Added label ${labelId} to card ${cardId}.`);
  },
);

server.tool(
  "trello_remove_label",
  "Remove a label from a card.",
  {
    cardId: z.string().describe("Card id"),
    labelId: z.string().describe("Label id"),
  },
  async ({ cardId, labelId }) => {
    await trelloFetch(`/cards/${cardId}/idLabels/${labelId}`, { method: "DELETE" });
    return txt(`Removed label ${labelId} from card ${cardId}.`);
  },
);

// ---------- write: lists ----------

server.tool(
  "trello_create_list",
  "Create a new list (column) on a board.",
  {
    boardId: z.string().describe("Target board id"),
    name: z.string().describe("List name"),
    pos: z.string().optional().describe("Position: 'top', 'bottom', or a number"),
  },
  async ({ boardId, name, pos }) => {
    const query: Record<string, string> = { name, idBoard: boardId };
    if (pos) query.pos = pos;
    const list = (await trelloFetch("/lists", { method: "POST", query })) as {
      id: string;
      name: string;
    };
    return txt(`Created list ${list.id}: ${list.name}`);
  },
);

// ---------- write: card delete (permanent) ----------

server.tool(
  "trello_delete_card",
  "PERMANENTLY delete a card. There is no undo — prefer trello_archive_card unless you really mean it.",
  { cardId: z.string().describe("Card id") },
  async ({ cardId }) => {
    await trelloFetch(`/cards/${cardId}`, { method: "DELETE" });
    return txt(`Deleted card ${cardId} (permanent).`);
  },
);

// ---------- write: boards / lists / labels ----------

server.tool(
  "trello_create_board",
  "Create a new board owned by the authenticated user.",
  {
    name: z.string().describe("Board name"),
    desc: z.string().optional().describe("Board description"),
    defaultLists: z
      .boolean()
      .optional()
      .describe("If false, skip the default 'To Do / Doing / Done' lists. Default true."),
    idOrganization: z.string().optional().describe("Workspace id to place the board in"),
  },
  async ({ name, desc, defaultLists, idOrganization }) => {
    const query: Record<string, string> = { name };
    if (desc) query.desc = desc;
    if (defaultLists === false) query.defaultLists = "false";
    if (idOrganization) query.idOrganization = idOrganization;
    const board = (await trelloFetch("/boards", { method: "POST", query })) as {
      id: string;
      name: string;
      url: string;
    };
    return txt(`Created board ${board.id}: ${board.name}\n${board.url}`);
  },
);

server.tool(
  "trello_close_board",
  "Close (archive) a board. Reversible from the Trello UI. Use this to tidy up boards created by mistake.",
  { boardId: z.string().describe("Board id") },
  async ({ boardId }) => {
    await trelloFetch(`/boards/${boardId}`, { method: "PUT", query: { closed: "true" } });
    return txt(`Closed board ${boardId}.`);
  },
);

server.tool(
  "trello_delete_label",
  "Permanently delete a label definition from its board. (Removes it from any cards using it.)",
  { labelId: z.string().describe("Label id") },
  async ({ labelId }) => {
    await trelloFetch(`/labels/${labelId}`, { method: "DELETE" });
    return txt(`Deleted label ${labelId}.`);
  },
);

server.tool(
  "trello_archive_list",
  "Archive a list (column). Cards on it stay archived-with-their-list; reversible from Trello UI.",
  { listId: z.string().describe("List id") },
  async ({ listId }) => {
    await trelloFetch(`/lists/${listId}`, { method: "PUT", query: { closed: "true" } });
    return txt(`Archived list ${listId}.`);
  },
);

server.tool(
  "trello_create_label",
  "Create a new label on a board. Color must be one of: yellow, purple, blue, red, green, orange, black, sky, pink, lime — or pass empty string for no color.",
  {
    boardId: z.string().describe("Board id"),
    name: z.string().describe("Label name"),
    color: z.string().describe("Trello color name, or '' for no color"),
  },
  async ({ boardId, name, color }) => {
    const label = (await trelloFetch("/labels", {
      method: "POST",
      query: { name, color, idBoard: boardId },
    })) as { id: string; name: string; color: string };
    return txt(`Created label ${label.id}: ${label.name} (${label.color || "no color"})`);
  },
);

// ---------- checklists ----------

server.tool(
  "trello_list_card_checklists",
  "List checklists on a card, including their items (id, name, state, pos).",
  { cardId: z.string().describe("Card id") },
  async ({ cardId }) => {
    const lists = (await trelloFetch(`/cards/${cardId}/checklists`, {
      query: {
        fields: "id,name,pos",
        checkItems: "all",
        checkItem_fields: "id,name,state,pos",
      },
    })) as Array<{
      id: string;
      name: string;
      pos: number;
      checkItems: Array<{ id: string; name: string; state: string; pos: number }>;
    }>;
    return json(lists);
  },
);

server.tool(
  "trello_create_checklist",
  "Add a new checklist to a card.",
  {
    cardId: z.string().describe("Card id"),
    name: z.string().describe("Checklist name"),
  },
  async ({ cardId, name }) => {
    const cl = (await trelloFetch("/checklists", {
      method: "POST",
      query: { idCard: cardId, name },
    })) as { id: string; name: string };
    return txt(`Created checklist ${cl.id}: ${cl.name} (on card ${cardId}).`);
  },
);

server.tool(
  "trello_delete_checklist",
  "Delete a checklist (and all its items) from its card.",
  { checklistId: z.string().describe("Checklist id") },
  async ({ checklistId }) => {
    await trelloFetch(`/checklists/${checklistId}`, { method: "DELETE" });
    return txt(`Deleted checklist ${checklistId}.`);
  },
);

server.tool(
  "trello_add_check_item",
  "Add an item to a checklist.",
  {
    checklistId: z.string().describe("Checklist id"),
    name: z.string().describe("Item text"),
    checked: z.boolean().optional().describe("Mark already complete on creation"),
    pos: z.string().optional().describe("'top', 'bottom', or a number"),
  },
  async ({ checklistId, name, checked, pos }) => {
    const query: Record<string, string> = { name };
    if (checked !== undefined) query.checked = String(checked);
    if (pos) query.pos = pos;
    const item = (await trelloFetch(`/checklists/${checklistId}/checkItems`, {
      method: "POST",
      query,
    })) as { id: string; name: string; state: string };
    return txt(`Added check item ${item.id}: ${item.name} [${item.state}]`);
  },
);

server.tool(
  "trello_update_check_item",
  "Mark a check item complete/incomplete, or rename it. Note: this endpoint requires both the cardId and the checkItemId.",
  {
    cardId: z.string().describe("Card id that the checklist belongs to"),
    checkItemId: z.string().describe("Check item id"),
    state: z.enum(["complete", "incomplete"]).optional().describe("complete or incomplete"),
    name: z.string().optional().describe("New item text"),
  },
  async ({ cardId, checkItemId, state, name }) => {
    const query: Record<string, string> = {};
    if (state) query.state = state;
    if (name !== undefined) query.name = name;
    if (!Object.keys(query).length) return txt("No fields provided; nothing changed.");
    const item = (await trelloFetch(`/cards/${cardId}/checkItem/${checkItemId}`, {
      method: "PUT",
      query,
    })) as { id: string; name: string; state: string };
    return txt(`Updated check item ${item.id}: ${item.name} [${item.state}]`);
  },
);

server.tool(
  "trello_remove_check_item",
  "Delete an item from a checklist.",
  {
    checklistId: z.string().describe("Checklist id"),
    checkItemId: z.string().describe("Check item id"),
  },
  async ({ checklistId, checkItemId }) => {
    await trelloFetch(`/checklists/${checklistId}/checkItems/${checkItemId}`, {
      method: "DELETE",
    });
    return txt(`Removed check item ${checkItemId} from checklist ${checklistId}.`);
  },
);

// ---------- attachments ----------

server.tool(
  "trello_add_url_attachment",
  "Attach a URL to a card. (For file uploads, ask — this needs a separate multipart endpoint that isn't wired up yet.)",
  {
    cardId: z.string().describe("Card id"),
    url: z.string().url().describe("URL to attach"),
    name: z.string().optional().describe("Display name for the attachment"),
  },
  async ({ cardId, url, name }) => {
    const query: Record<string, string> = { url };
    if (name) query.name = name;
    const att = (await trelloFetch(`/cards/${cardId}/attachments`, {
      method: "POST",
      query,
    })) as { id: string; name: string; url: string };
    return txt(`Attached ${att.id}: ${att.name}\n${att.url}`);
  },
);

server.tool(
  "trello_remove_attachment",
  "Remove an attachment from a card.",
  {
    cardId: z.string().describe("Card id"),
    attachmentId: z.string().describe("Attachment id"),
  },
  async ({ cardId, attachmentId }) => {
    await trelloFetch(`/cards/${cardId}/attachments/${attachmentId}`, { method: "DELETE" });
    return txt(`Removed attachment ${attachmentId} from card ${cardId}.`);
  },
);

// ---------- custom fields ----------

server.tool(
  "trello_list_board_custom_fields",
  "List custom field definitions on a board. Returns id, name, type ('text'|'number'|'date'|'checkbox'|'list'), and (for list type) options with their idValues.",
  { boardId: z.string().describe("Board id") },
  async ({ boardId }) => {
    const fields = (await trelloFetch(`/boards/${boardId}/customFields`)) as Array<{
      id: string;
      name: string;
      type: string;
      options?: Array<{ id: string; value: { text?: string } }>;
    }>;
    return json(fields);
  },
);

server.tool(
  "trello_set_custom_field",
  "Set a custom field value on a card. Provide exactly ONE of: text, number, checked, date, idValue (for 'list' fields, the option's id from trello_list_board_custom_fields).",
  {
    cardId: z.string().describe("Card id"),
    customFieldId: z.string().describe("Custom field definition id"),
    text: z.string().optional(),
    number: z.string().optional().describe("Numeric as string (Trello expects string here)"),
    checked: z.boolean().optional(),
    date: z.string().optional().describe("ISO 8601"),
    idValue: z.string().optional().describe("Option id for 'list' type fields"),
  },
  async ({ cardId, customFieldId, text: t, number: n, checked, date, idValue }) => {
    const provided = [t, n, checked, date, idValue].filter((v) => v !== undefined).length;
    if (provided !== 1) {
      throw new Error(
        "Provide exactly one of: text, number, checked, date, idValue. Got " + provided + ".",
      );
    }
    let body: unknown;
    if (idValue !== undefined) {
      body = { idValue };
    } else if (t !== undefined) {
      body = { value: { text: t } };
    } else if (n !== undefined) {
      body = { value: { number: n } };
    } else if (checked !== undefined) {
      body = { value: { checked: String(checked) } };
    } else {
      body = { value: { date } };
    }
    await trelloFetch(`/card/${cardId}/customField/${customFieldId}/item`, {
      method: "PUT",
      json: body,
    });
    return txt(`Set custom field ${customFieldId} on card ${cardId}.`);
  },
);

const transport = new StdioServerTransport();
await server.connect(transport);
