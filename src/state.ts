import { readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";

import type { DeliveryRecord } from "./delivery.ts";

interface StateFile {
  deliveries?: DeliveryRecord[];
}

export class State {
  readonly #path: string;
  readonly #temporaryPath: string;
  readonly #deliveries = new Map<string, DeliveryRecord>();
  #writes = Promise.resolve();

  constructor(directory: string) {
    this.#path = join(directory, "state.json");
    this.#temporaryPath = `${this.#path}.tmp`;
  }

  async load(): Promise<void> {
    let contents: string;
    try {
      contents = await readFile(this.#path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    const state = JSON.parse(contents) as StateFile;
    for (const delivery of state.deliveries ?? []) {
      if (delivery?.id) this.#deliveries.set(delivery.id, delivery);
    }
  }

  deliveries(chatId: string): DeliveryRecord[] {
    return [...this.#deliveries.values()].filter((delivery) => delivery.clientId === chatId);
  }

  addDelivery(delivery: DeliveryRecord): Promise<void> {
    this.#deliveries.set(delivery.id, delivery);
    return this.#save();
  }

  async acknowledge(deliveries: DeliveryRecord[], signal: AbortSignal): Promise<void> {
    if (deliveries.length === 0) return;
    signal.throwIfAborted();
    for (const delivery of deliveries) this.#deliveries.delete(delivery.id);
    try {
      await this.#save();
      signal.throwIfAborted();
    } catch (error) {
      for (const delivery of deliveries) this.#deliveries.set(delivery.id, delivery);
      await this.#save();
      throw error;
    }
  }

  #save(): Promise<void> {
    const saved = this.#writes.then(async () => {
      await writeFile(
        this.#temporaryPath,
        `${JSON.stringify({ deliveries: [...this.#deliveries.values()] }, null, 2)}\n`,
        {
          mode: 0o600,
        },
      );
      await rename(this.#temporaryPath, this.#path);
    });
    this.#writes = saved.catch(() => {});
    return saved;
  }
}
