import { execFile } from "node:child_process";
import { createReadStream, statSync } from "node:fs";
import { open, readdir, readlink, watch } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

async function locked(path: string) {
  await using file = await open(path);
  // Windows enforces byte-range locks even beyond EOF on an empty file.
  try {
    await file.read(Buffer.alloc(1), 0, 1, 0);
    return false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EBUSY") return true;
    throw error;
  }
}

// Taking even a shared lock can prevent Codex from resuming the thread.
export async function openThreads(directory: string, pids: Set<number>): Promise<Set<string>> {
  const ids = new Set<string>();
  function collect(path: string) {
    if (dirname(path) !== directory || !path.endsWith(".lock")) return;
    const id = basename(path, ".lock");
    if (!id.startsWith(".")) ids.add(id);
  }
  if (!pids.size) return ids;
  if (process.platform === "win32") {
    for (const name of await readdir(directory)) {
      if (!name.endsWith(".lock") || name.startsWith(".")) continue;
      const path = join(directory, name);
      try {
        if (await locked(path)) collect(path);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
  } else if (process.platform === "darwin") {
    const { stdout } = await run("/usr/sbin/lsof", [
      "-nP",
      "-F0n",
      "-p",
      [...pids].join(","),
    ]).catch((error: unknown) => {
      // lsof can still return other clients' files when one process has exited.
      const result = error as { code?: number; stdout: string; stderr: string };
      if (result.code === 1 && !result.stderr) return result;
      throw error;
    });
    for (const field of stdout.split("\0")) if (field.startsWith("n")) collect(field.slice(1));
  } else if (process.platform === "linux") {
    for (const pid of pids) {
      const dir = `/proc/${pid}/fd`;
      const fds = await readdir(dir).catch((error: unknown) => {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
        throw error;
      });
      for (const fd of fds) {
        try {
          collect(await readlink(join(dir, fd)));
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
      }
    }
  }
  return ids;
}

interface TurnEvent {
  type: "task_started" | "task_complete" | "turn_aborted";
  turn_id: string;
  error?: { message: string } | null;
}

// The rollout is flushed before Codex updates its indexed view of the turn.
export async function* turnEvents(path: string, signal: AbortSignal) {
  let offset = statSync(path).size;
  for await (const _ of watch(path, { signal })) {
    const size = statSync(path).size;
    if (size <= offset) continue;
    let text = "";
    for await (const chunk of createReadStream(path, {
      start: offset,
      end: size - 1,
      encoding: "utf8",
    })) {
      text += chunk;
      const end = text.lastIndexOf("\n") + 1;
      if (!end) continue;
      offset += Buffer.byteLength(text.slice(0, end));
      for (const line of text.slice(0, end - 1).split("\n")) {
        const { type, payload } = JSON.parse(line) as { type: string; payload: TurnEvent };
        if (
          type === "event_msg" &&
          payload.turn_id &&
          (payload.type === "task_started" ||
            payload.type === "task_complete" ||
            payload.type === "turn_aborted")
        )
          yield payload;
      }
      text = text.slice(end);
    }
  }
}
