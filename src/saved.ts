import { existsSync } from "node:fs";
import { type FileHandle, open, readFile, readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";

import { entryActivity, hasContent } from "./activity.ts";
import type { Config } from "./config.ts";
import type { SavedSession } from "./ipc.ts";
import { agent as agents, type LaunchRequest } from "./launch.ts";

type Agent = LaunchRequest["agent"];

async function* entries(root: string, suffix: string, signal?: AbortSignal, flat = false) {
  if (!existsSync(root)) return;
  const directories = flat
    ? [root]
    : (await readdir(root, { withFileTypes: true }))
        .filter((entry) => entry.isDirectory())
        .map((entry) => join(root, entry.name));
  for (const path of directories) {
    for (const file of await readdir(path, { withFileTypes: true })) {
      signal?.throwIfAborted();
      if (file.name.endsWith(suffix) && file.isFile()) yield join(path, file.name);
    }
  }
}

async function* backwards(file: FileHandle, signal?: AbortSignal) {
  let offset = (await file.stat()).size;
  const fragments: Buffer[] = [];
  while (offset) {
    signal?.throwIfAborted();
    const length = Math.min(offset, 64 * 1024);
    offset -= length;
    const { buffer, bytesRead } = await file.read(Buffer.allocUnsafe(length), 0, length, offset);
    if (bytesRead !== length) throw new Error("Session file changed while reading");
    let end = length;
    while (end) {
      const newline = buffer.lastIndexOf(10, end - 1);
      if (newline < 0) break;
      const row = buffer.subarray(newline + 1, end);
      if (fragments.length) {
        fragments.push(row);
        yield Buffer.concat(fragments.reverse());
        fragments.length = 0;
      } else if (row.length) yield row;
      end = newline;
    }
    if (end) fragments.push(buffer.subarray(0, end));
  }
  if (fragments.length) yield Buffer.concat(fragments.reverse());
}

async function journalDirectory(agent: "pi" | "omp") {
  const override = process.env.PI_CODING_AGENT_DIR;
  const base = override ?? join(homedir(), `.${agent}`, "agent");
  if (agent === "pi") {
    const settings = join(base, "settings.json");
    const custom =
      process.env.PI_CODING_AGENT_SESSION_DIR ||
      (existsSync(settings) && JSON.parse(await readFile(settings, "utf8")).sessionDir);
    if (typeof custom === "string" && custom)
      return {
        root: custom.startsWith("~/") ? join(homedir(), custom.slice(2)) : resolve(custom),
        flat: true,
      };
  }
  if (agent === "omp" && !override && process.env.XDG_DATA_HOME) {
    const data = join(process.env.XDG_DATA_HOME, "omp");
    if (existsSync(data)) return { root: join(data, "sessions") };
  }
  return { root: join(base, "sessions") };
}

export async function claudeTranscript(path: string, leaf?: string, signal?: AbortSignal) {
  await using file = await open(path);
  const id = basename(path, ".jsonl");
  let name: string | undefined;
  let cwd: string | undefined;
  let remote: boolean | undefined;
  let lastActiveAt: number | undefined;
  let parent = leaf;
  for await (const line of backwards(file, signal)) {
    const row = JSON.parse(line.toString());
    if (row.isSidechain || row.sessionId !== id) continue;
    if (row.type === "custom-title") name ??= row.customTitle;
    if (row.type === "ai-title") name ??= row.aiTitle;
    if (!row.uuid || (parent && row.uuid !== parent)) continue;
    parent = row.parentUuid;
    cwd ??= row.cwd;
    if (row.type === "assistant" && row.message?.model !== "<synthetic>")
      remote ??= row.requestedModel === "chappie-remote" && row.message?.model === "remote";
    if (
      !row.isMeta &&
      !row.isCompactSummary &&
      !row.isApiErrorMessage &&
      (row.type === "assistant" || (row.type === "user" && row.origin?.kind !== "plugin")) &&
      hasContent(row.message?.content)
    )
      lastActiveAt ??= Date.parse(row.timestamp);
    if (
      !parent ||
      (leaf ? lastActiveAt : remote === false || (remote && cwd && lastActiveAt && name))
    )
      break;
  }
  return { id, remote, cwd, ...(name ? { name } : {}), ...(lastActiveAt ? { lastActiveAt } : {}) };
}

async function journal(path: string, agent: "pi" | "omp", id?: string, signal?: AbortSignal) {
  await using file = await open(path);
  let name: string | undefined;
  let parent: string | null | undefined;
  let model: string | undefined;
  let lastActiveAt: number | undefined;
  let reset = false;
  let titleOnly = false;
  for await (const line of backwards(file, signal)) {
    if (titleOnly && !line.includes('"session_info"')) continue;
    const row = JSON.parse(line.toString());
    if (row.type === "session" || !row.id) break;
    if (row.type === "session_info" && name === undefined) name = row.name ?? "";
    if (titleOnly) {
      if (name !== undefined) break;
      continue;
    }
    if (parent !== undefined && row.id !== parent) continue;
    parent = row.parentId;
    if (row.type === "reset_boundary") reset = true;
    if (!reset) lastActiveAt ??= entryActivity(row);
    if (row.type === "model_change") {
      if (agent === "pi") model ??= `${row.provider}/${row.modelId}`;
      else if ((!row.role || row.role === "default") && !row.resolvedModelIsFallback)
        model ??= row.model;
    } else if (agent === "pi" && row.type === "message" && row.message.role === "assistant") {
      model ??= `${row.message.provider}/${row.message.model}`;
    }
    if (model && (id || !model.startsWith("chappie/"))) break;
    if ((model && (lastActiveAt || reset)) || !parent) {
      if (!model || agent !== "pi" || name !== undefined) break;
      titleOnly = true;
    }
  }
  if (!model?.startsWith("chappie/")) return;

  let header: { id: string; cwd: string; title?: string } | undefined;
  for await (const line of file.readLines({ autoClose: false })) {
    const row = JSON.parse(line);
    if (row.type === "title") name = row.title;
    else {
      if (row.type !== "session" || !row.id || !row.cwd || (id && row.id !== id)) return;
      header = row;
      break;
    }
  }
  if (!header) return;
  name ??= header.title;
  return {
    id: header.id,
    agent,
    cwd: header.cwd,
    model,
    ...(name ? { name } : {}),
    ...(lastActiveAt ? { lastActiveAt } : {}),
  };
}

export interface Query {
  config: Config;
  id?: string;
  signal?: AbortSignal;
  errors: string[];
}

async function collect(
  paths: AsyncIterable<string>,
  query: Query,
  read: (path: string) => Promise<SavedSession | undefined>,
) {
  const matches = [];
  for await (const path of paths) {
    try {
      const session = await read(path);
      if (session) matches.push(session);
    } catch (error) {
      query.signal?.throwIfAborted();
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      const message = `Cannot read session ${basename(path)}`;
      if (query.id) throw new Error(message, { cause: error });
      query.errors.push(message);
    }
  }
  return matches;
}

async function lookup(agent: Agent, query: Query): Promise<SavedSession[]> {
  const { id, signal } = query;
  switch (agent) {
    case "pi":
    case "omp": {
      const { root, flat } = await journalDirectory(agent);
      const files = entries(root, id ? `_${id}.jsonl` : ".jsonl", signal, flat);
      return collect(files, query, (path) => journal(path, agent, id, signal));
    }
    case "dsh": {
      const { dshLogs, dshSession } = await import("./dsh-sessions.ts");
      return collect(dshLogs(id), query, (path) => dshSession(path, signal));
    }
    case "opencode":
      return (await import("./opencode-sessions.ts")).savedOpenCode(query);
    case "codex":
      return (await import("./threads.ts")).savedThreads(query);
    case "claude": {
      const root = join(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude"), "projects");
      return collect(entries(root, id ? `${id}.jsonl` : ".jsonl", signal), query, async (path) => {
        if (id && basename(path, ".jsonl") !== id) return;
        const { cwd, remote, ...session } = await claudeTranscript(path, undefined, signal);
        if (remote && cwd) return { ...session, cwd, agent: "claude", model: "remote" };
      });
    }
    default:
      return [];
  }
}

export async function savedSessions(agent: Agent | undefined, signal: AbortSignal, config: Config) {
  const saved: SavedSession[] = [];
  const errors: string[] = [];
  for (const name of agent ? [agent] : agents.options) {
    try {
      saved.push(...(await lookup(name, { signal, errors, config })));
    } catch (error) {
      signal.throwIfAborted();
      errors.push(`${name}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return { saved, ...(errors.length ? { errors } : {}) };
}

export async function resumeDirectory(agent: Agent, id: string, config: Config) {
  const matches = await lookup(agent, { id, errors: [], config });
  const [session] = matches;
  if (!session) throw new Error(`No saved Remote session ${id} in ${agent}`);
  if (matches.length > 1) throw new Error(`Multiple ${agent} sessions have ID ${id}`);
  return session.cwd;
}
