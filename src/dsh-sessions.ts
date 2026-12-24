import { createReadStream, existsSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join, basename, dirname } from "node:path";
import { createInterface } from "node:readline";
import { createZstdDecompress } from "node:zlib";

import type {} from "@deepseek-ai/dsh-agent";
import type { SessionEvent, SessionHeader } from "@deepseek-ai/dsh-session";
import type {} from "@deepseek-ai/dsh-session-title";
import type {} from "@deepseek-ai/dsh-working-directory";

import { hasContent } from "./activity.ts";
import type { SavedSession } from "./ipc.ts";

export function dshWork(event: SessionEvent) {
  switch (event.type) {
    case "tool/call":
    case "tool/result":
      return true;
    case "user/message":
      return event.data.source.kind === "user" && hasContent(event.data.content);
    case "assistant/message":
      return hasContent(event.data.message.content);
    default:
      return false;
  }
}

export async function* dshLogs(id?: string) {
  const root = join(process.env.DSH_HOME ?? join(homedir(), ".dsh"), "sessions");
  if (!existsSync(root)) return;
  for (const project of await readdir(root, { withFileTypes: true })) {
    if (!project.isDirectory()) continue;
    for (const entry of await readdir(join(root, project.name), { withFileTypes: true })) {
      if (!entry.isDirectory() || (id && entry.name !== id)) continue;
      const dir = join(root, project.name, entry.name);
      const logs = (await readdir(dir)).filter((name) =>
        /^session(?:\.v\d+)?\.jsonl(?:\.zstd)?$/.test(name),
      );
      const latest = logs.sort((a, b) => a.localeCompare(b, "en", { numeric: true })).at(-1);
      if (latest) yield join(dir, latest);
    }
  }
}

export async function dshSession(
  path: string,
  signal?: AbortSignal,
): Promise<SavedSession | undefined> {
  const source = createReadStream(path, { signal });
  const input = path.endsWith(".zstd") ? source.pipe(createZstdDecompress()) : source;
  if (input !== source) source.on("error", (error) => input.destroy(error));
  let header: SessionHeader | undefined;
  let cwd: string | undefined;
  let name: string | undefined;
  let lastActiveAt: number | undefined;
  let pending: { provider: string; model: string } | undefined;
  let used: typeof pending;
  try {
    for await (const line of createInterface({ input, crlfDelay: Infinity })) {
      if (!header) {
        header = JSON.parse(line) as SessionHeader;
        if (header.id !== basename(dirname(path)) || header.origin === "subagent") return;
        cwd = header.cwd;
        continue;
      }
      const event = JSON.parse(line) as SessionEvent;
      if (dshWork(event)) lastActiveAt = event.time;
      switch (event.type) {
        case "workspace-root/change":
          cwd = event.data.cwd;
          break;
        case "session/title":
          name = event.data.title;
          break;
        case "model/selection":
          pending = event.data;
          break;
        case "request/header":
          used = event.data.header.config;
          if (pending?.provider === used.provider && pending.model === used.model)
            pending = undefined;
          break;
      }
    }
  } finally {
    source.destroy();
    input.destroy();
  }
  const selected = pending ?? used;
  if (!header || !cwd || selected?.provider !== "chappie") return;
  return {
    agent: "dsh",
    id: header.id,
    cwd,
    model: `chappie/${selected.model}`,
    ...(name ? { name } : {}),
    ...(lastActiveAt ? { lastActiveAt } : {}),
  };
}
