import { randomUUID } from "node:crypto";
import { link, mkdir, mkdtempDisposable, readFile, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";

import * as z from "zod";

import { type Config, getDirectory } from "./config.ts";
import { type ConnectionCallbacks, IpcClient } from "./ipc.ts";
import { type LaunchRequest, openTerminal } from "./launch.ts";
import { resumeDirectory, savedSessions } from "./saved.ts";

export interface DeviceDescription {
  id: string;
  name: string;
  platform: string;
}

let identity: Promise<string> | undefined;

export class Client extends IpcClient {
  handling = 0;
  #registered = false;

  override get connected() {
    return this.#registered && super.connected;
  }

  constructor(
    config: Config,
    callbacks: Partial<ConnectionCallbacks> & {
      onActivity?(): void;
      launcher?: {
        agent: LaunchRequest["agent"];
        launch(request: LaunchRequest & { cwd: string }): Promise<string>;
      };
    } = {},
  ) {
    const scans = new Map<number, AbortController>();
    super(getDirectory(), config.connect, {
      onOpen: async () => {
        await this.send({
          type: "client",
          device: await device(),
          ...(callbacks.launcher ? { launcher: callbacks.launcher.agent } : {}),
        });
        this.#registered = true;
        await callbacks.onOpen?.();
      },
      onMessage: async (message) => {
        switch (message.type) {
          case "response":
          case "synced":
          case "stored":
          case "ackInputs":
          case "launchDone":
            return callbacks.onMessage?.(message);
          case "cancel":
            if (!scans.has(message.id)) return callbacks.onMessage?.(message);
            scans.get(message.id)?.abort();
            return;
        }
        this.handling++;
        callbacks.onActivity?.();
        try {
          if (message.type === "saved") {
            const controller = new AbortController();
            scans.set(message.id, controller);
            try {
              const result = await savedSessions(message.agent, controller.signal, config);
              if (!controller.signal.aborted)
                await this.send({ type: "result", id: message.id, ...result });
            } catch (error) {
              if (!controller.signal.aborted) throw error;
            } finally {
              scans.delete(message.id);
            }
            return;
          }
          if (message.type !== "launch") return await callbacks.onMessage?.(message);
          try {
            const cwd = message.sessionId
              ? await resumeDirectory(message.agent, message.sessionId, config)
              : message.cwd;
            if (!cwd) throw new Error("Missing working directory");
            const request = { ...message, cwd };
            if (callbacks.launcher?.agent === message.agent) {
              const sessionId = await callbacks.launcher.launch(request);
              await this.send({ type: "launched", id: message.id, sessionId });
            } else await openTerminal(request, config);
          } catch (error) {
            await this.send({
              type: "launched",
              id: message.id,
              error: error instanceof Error ? error.message : String(error),
            });
          }
        } finally {
          this.handling--;
          callbacks.onActivity?.();
        }
      },
      onClose: (error) => {
        this.#registered = false;
        for (const controller of scans.values()) controller.abort();
        callbacks.onClose?.(error);
      },
      onStatus: (status) => callbacks.onStatus?.(status),
    });
  }
}

async function device(): Promise<DeviceDescription> {
  identity ??= (async () => {
    const directory = getDirectory();
    const path = join(directory, "device.json");
    try {
      return z.string().parse(JSON.parse(await readFile(path, "utf8")));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    await mkdir(directory, { recursive: true });
    await using temporary = await mkdtempDisposable(join(directory, "device-"));
    const source = join(temporary.path, "id");
    await writeFile(source, JSON.stringify(randomUUID()));
    try {
      await link(source, path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    return z.string().parse(JSON.parse(await readFile(path, "utf8")));
  })();
  return { id: await identity, name: hostname(), platform: process.platform };
}
