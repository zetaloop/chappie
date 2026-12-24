import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { hasContent } from "./activity.ts";
import { AppServer } from "./appserver.ts";
import type { SavedSession } from "./ipc.ts";
import type { Query } from "./saved.ts";

export interface Thread {
  id: string;
  preview?: string;
  path?: string | null;
  threadSource?: string | null;
  source?: string | { subAgent?: unknown };
  cwd: string;
  name: string | null;
  model: string | null;
  modelProvider: string;
  status: { type: string };
}

interface Timing {
  startedAtMs?: number | null;
  completedAtMs?: number | null;
}

export interface Item extends Timing {
  id: string;
  type: string;
  content?: Record<string, unknown>[];
  clientId?: string | null;
  contentItems?: Record<string, unknown>[] | null;
  path?: string;
  success?: boolean | null;
  text?: string;
  output?: unknown;
  aggregatedOutput?: string;
  status?: string;
  exitCode?: number | null;
  error?: unknown;
  result?: {
    content: Record<string, unknown>[];
    _meta?: { details?: unknown } | null;
  } | null;
  [key: string]: unknown;
}

export interface Turn {
  id: string;
  status: string;
  items: Item[];
  completedAt?: number | null;
  error?: { message: string } | null;
}

export interface Page<T> {
  data: T[];
  nextCursor: string | null;
}

function turnActivity(items: Item[]) {
  let latest = 0;
  for (const item of items) {
    switch (item.type) {
      case "userMessage":
        if (!hasContent(item.content)) continue;
        break;
      case "agentMessage":
        if (!item.text) continue;
        break;
      case "commandExecution":
      case "fileChange":
      case "functionCallOutput":
      case "mcpToolCall":
      case "dynamicToolCall":
      case "collabAgentToolCall":
      case "imageView":
      case "imageGeneration":
      case "webSearch":
        break;
      default:
        continue;
    }
    latest = Math.max(latest, item.completedAtMs ?? item.startedAtMs ?? 0);
  }
  return latest || undefined;
}

export async function threadActivity(connection: AppServer, thread: Thread, signal?: AbortSignal) {
  let cursor: string | null = null;
  do {
    let page: Page<Turn>;
    try {
      page = await connection.request(
        "thread/turns/list",
        {
          threadId: thread.id,
          itemsView: "full",
          limit: 1,
          cursor,
        },
        signal,
      );
    } catch (error) {
      // A thread has no readable rollout until the first user message.
      if (!cursor && !thread.preview && (error as { code?: number }).code === -32600) return;
      throw error;
    }
    for (const turn of page.data) {
      const time = turnActivity(turn.items);
      if (time) return time;
    }
    cursor = page.nextCursor;
  } while (cursor);
}

export function remoteThread(thread: Thread) {
  return (
    thread.modelProvider === "chappie" &&
    (!thread.threadSource || thread.threadSource === "user") &&
    !(typeof thread.source === "object" && thread.source?.subAgent)
  );
}

export async function savedThreads({ id, signal, config }: Query) {
  const endpoint = config.codex?.appServer;
  if (!endpoint && !existsSync(process.env.CODEX_HOME ?? join(homedir(), ".codex"))) return [];
  const server = new AppServer(() => {});
  const saved = new Map<string, SavedSession>();
  try {
    if (endpoint) await server.connect(endpoint);
    else await server.start();
    let cursor: string | null = null;
    do {
      const page: Page<Thread> = id
        ? {
            data: [
              (await server.request<{ thread: Thread }>("thread/read", { threadId: id }, signal))
                .thread,
            ],
            nextCursor: null,
          }
        : await server.request("thread/list", { modelProviders: ["chappie"], cursor }, signal);
      for (const thread of page.data) {
        if (saved.has(thread.id) || !remoteThread(thread) || (id && thread.id !== id)) continue;
        const lastActiveAt = id ? undefined : await threadActivity(server, thread, signal);
        saved.set(thread.id, {
          id: thread.id,
          agent: "codex",
          cwd: thread.cwd,
          model: `chappie/${thread.model ?? "remote"}`,
          ...(thread.name ? { name: thread.name } : {}),
          ...(lastActiveAt ? { lastActiveAt } : {}),
        });
      }
      cursor = page.nextCursor;
    } while (cursor);
  } finally {
    server.close();
  }
  return [...saved.values()];
}
