import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, normalize, resolve } from "node:path";

import type { SessionInfo, SessionMessageInfo } from "@opencode/client";

import { hasContent } from "./activity.ts";
import type { Config } from "./config.ts";
import type { SavedSession } from "./ipc.ts";
import { type LaunchJob, run } from "./launch.ts";
import type { Query } from "./saved.ts";

export async function messageActivity(messages: AsyncIterable<SessionMessageInfo>) {
  for await (const message of messages) {
    if (message.type === "user") return message.time.created;
    if (message.type === "shell") return message.time.completed ?? message.time.created;
    if (message.type === "assistant" && hasContent(message.content)) {
      let time = message.time.completed ?? message.time.streamed ?? message.time.created;
      for (const part of message.content) {
        if (part.type === "tool")
          time = Math.max(time, part.time.completed ?? part.time.ran ?? part.time.created);
      }
      return time;
    }
  }
}

interface Page<T> {
  data: T[];
  cursor: { next?: string };
}

type Endpoint = NonNullable<Config["opencode"]>;

async function serverSessions({ id, signal }: Query, endpoint: Endpoint) {
  const headers = new Headers();
  if (endpoint.password)
    headers.set(
      "Authorization",
      `Basic ${Buffer.from(`opencode:${endpoint.password}`).toString("base64")}`,
    );
  async function get<T>(path: string, params: Record<string, string> = {}): Promise<T> {
    const url = new URL(`/api/session${path}`, endpoint.url);
    url.search = new URLSearchParams(params).toString();
    const res = await fetch(url, { headers, signal: signal ?? null });
    if (!res.ok) throw new Error(`OpenCode returned HTTP ${res.status}`);
    return res.json() as Promise<T>;
  }
  async function* pages<T>(path: string, params: Record<string, string>) {
    let cursor: string | undefined;
    do {
      const page: Page<T> = await get(path, cursor ? { cursor } : params);
      yield* page.data;
      cursor = page.cursor.next;
    } while (cursor);
  }
  async function* messages(session: SessionInfo) {
    let boundary = session.revert?.messageID;
    for await (const message of pages<SessionMessageInfo>(
      `/${encodeURIComponent(session.id)}/message`,
      { order: "desc" },
    )) {
      if (!boundary) yield message;
      else if (message.id === boundary) boundary = undefined;
    }
  }
  const sessions = id
    ? [(await get<{ data: SessionInfo }>(`/${encodeURIComponent(id)}`)).data]
    : pages<SessionInfo>("", { archived: "false" });
  const saved: SavedSession[] = [];
  for await (const session of sessions) {
    if (
      session.model?.providerID !== "chappie" ||
      session.parentID ||
      session.time.archived ||
      (id && id !== session.id)
    )
      continue;
    const lastActiveAt = id ? undefined : await messageActivity(messages(session));
    saved.push({
      id: session.id,
      agent: "opencode",
      cwd: session.location.directory,
      model: `chappie/${session.model.id}`,
      ...(session.title ? { name: session.title } : {}),
      ...(lastActiveAt ? { lastActiveAt } : {}),
    });
  }
  return saved;
}

export async function savedOpenCode(query: Query) {
  if (query.config.opencode) return serverSessions(query, query.config.opencode);
  const data = join(process.env.XDG_DATA_HOME ?? join(homedir(), ".local/share"), "opencode");
  const path = resolve(data, process.env.OPENCODE_DB ?? "opencode.db");
  if (!existsSync(path)) return [];
  const { DatabaseSync } = await import("node:sqlite");
  using db = new DatabaseSync(path, { readOnly: true });
  const sessions =
    db.prepare(`SELECT id, directory, title, json_extract(model, '$.id') AS model, json_extract(revert, '$.messageID') AS boundary
    FROM session_v2 WHERE parent_id IS NULL AND time_archived IS NULL AND json_extract(model, '$.providerID') = 'chappie'
    ${query.id ? "AND id = ?" : ""}`);
  const rows = db.prepare(`SELECT id, type, data FROM session_message WHERE session_id = ?
    AND (? IS NULL OR seq < (SELECT seq FROM session_message WHERE id = ?))
    AND type IN ('assistant','user','shell') ORDER BY seq DESC`);
  const parts = db.prepare(`SELECT data FROM session_part WHERE message_id = ? ORDER BY ordinal`);
  async function* messages(id: string, boundary: string | null) {
    for (const row of rows.iterate(id, boundary, boundary)) {
      query.signal?.throwIfAborted();
      const message = JSON.parse(row.data as string);
      // OpenCode stores assistant content inline or as ordered parts.
      if (row.type === "assistant" && !message.content?.length)
        message.content = parts
          .all(row.id as string)
          .map((part) => JSON.parse(part.data as string));
      yield { ...message, type: row.type } as SessionMessageInfo;
    }
  }
  const saved: SavedSession[] = [];
  for (const row of sessions.all(...(query.id ? [query.id] : []))) {
    query.signal?.throwIfAborted();
    const id = row.id as string;
    const lastActiveAt = query.id
      ? undefined
      : await messageActivity(messages(id, row.boundary as string | null));
    saved.push({
      id,
      agent: "opencode",
      cwd: normalize(row.directory as string),
      model: `chappie/${row.model as string}`,
      ...(row.title ? { name: row.title as string } : {}),
      ...(lastActiveAt ? { lastActiveAt } : {}),
    });
  }
  return saved;
}

export async function openCodeSession(job: LaunchJob) {
  const endpoint = job.config.opencode;
  async function request<T>(
    operation: string,
    params: Record<string, string> = {},
    data?: unknown,
  ): Promise<T> {
    const args = endpoint ? ["--server", endpoint.url] : [];
    args.push("api", operation);
    for (const [key, value] of Object.entries(params)) args.push("--param", `${key}=${value}`);
    if (data) args.push("--data", JSON.stringify(data));
    const env = endpoint?.password
      ? { ...process.env, OPENCODE_PASSWORD: endpoint.password }
      : process.env;
    const text = await run("opencode", args, { env });
    return JSON.parse(text || "null");
  }
  const model = { providerID: "chappie", id: "remote" };
  if (job.sessionId) {
    const sessionID = job.sessionId;
    const { data } = await request<{ data: SessionInfo }>("session.get", { sessionID });
    if (data.id !== sessionID || data.model?.providerID !== model.providerID)
      throw new Error(`No saved Remote session ${sessionID} in OpenCode`);
    if (data.model.id !== model.id) await request("session.switchModel", { sessionID }, { model });
    return sessionID;
  }
  const { data } = await request<{ data: SessionInfo }>(
    "session.create",
    {},
    { location: { directory: job.cwd }, model, agent: job.mode },
  );
  return data.id;
}
