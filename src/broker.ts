import { randomUUID } from "node:crypto";
import { addAbortListener } from "node:events";
import { mkdir } from "node:fs/promises";

import { lastActive, type Source } from "./activity.ts";
import type { DeviceDescription } from "./client.ts";
import { readConfig } from "./config.ts";
import type { DeliveryRecord } from "./delivery.ts";
import type { ToolCall } from "./host.ts";
import {
  type BrokerMessage,
  type CallResult,
  type ChatResult,
  type ClientRequest,
  IpcServer,
  type JsonLinePeer,
  type MessageInput,
  type SessionDescription,
  type SavedSession,
  type SessionInput,
  type SessionInspection,
  type SessionMessage,
  type SessionResult,
} from "./ipc.ts";
import type { LaunchInput, LaunchRequest, SessionsInput } from "./launch.ts";
import { type ResourceData, resourceSessionId } from "./resources.ts";
import { State } from "./state.ts";
import type { ToolInput } from "./tools.ts";

interface RegisteredSession {
  description: SessionDescription;
  peer: JsonLinePeer<SessionMessage, BrokerMessage>;
  lastActiveAt: number | undefined;
}

interface PendingRequest {
  peer: JsonLinePeer<SessionMessage, BrokerMessage>;
  resolve(result: SessionResult): void;
  reject(error: Error): void;
  signal: AbortSignal;
  onAbort: () => void;
}

interface PendingLaunch {
  peer: JsonLinePeer<SessionMessage, BrokerMessage>;
  worker?: JsonLinePeer<SessionMessage, BrokerMessage>;
  device: string;
  request?: LaunchRequest;
  target?: string;
  sessionId?: string;
  resolve(sessionId: string): void;
  reject: (error: Error) => void;
}

export interface InitializedSession extends Omit<SessionInspection, "tools"> {
  globalAgents?: { path: string };
  inputs: SessionInput[];
  tools: { name: string; description: string }[];
}

export interface InspectedSession extends SessionInspection {
  inputs: SessionInput[];
}

export class Broker {
  readonly #directory: string;
  readonly #ipc: IpcServer;
  readonly #state: State;
  readonly #sessions = new Map<string, Map<RegisteredSession["peer"], RegisteredSession>>();
  readonly #clients = new Map<
    JsonLinePeer<SessionMessage, BrokerMessage>,
    Extract<SessionMessage, { type: "client" }>
  >();
  readonly #launches = new Map<string, PendingLaunch>();
  readonly #resources = new Map<string, JsonLinePeer<SessionMessage, BrokerMessage>>();
  readonly #pending = new Map<number, PendingRequest>();
  readonly #relays = new Map<
    JsonLinePeer<SessionMessage, BrokerMessage>,
    Map<number, AbortController>
  >();
  #nextRequestId = 1;

  constructor(directory: string) {
    this.#directory = directory;
    this.#state = new State(directory);
    this.#ipc = new IpcServer(
      directory,
      (peer, message) => this.#receive(peer, message),
      (peer) => this.#removePeer(peer),
    );
  }

  async start(): Promise<void> {
    const config = await readConfig(this.#directory);
    await mkdir(this.#directory, { recursive: true });
    await this.#state.load();
    await this.#ipc.start(config.listen ?? false);
  }

  async close(): Promise<void> {
    const error = new Error("Chappie broker ended");
    for (const launch of this.#launches.values()) launch.reject(error);
    this.#launches.clear();
    this.#clients.clear();
    for (const relays of this.#relays.values()) {
      for (const controller of relays.values()) controller.abort(error);
    }
    this.#relays.clear();
    for (const [id, pending] of this.#pending) {
      this.#finishRequest(id, pending);
      pending.reject(error);
    }
    this.#sessions.clear();
    this.#resources.clear();
    await this.#ipc.close();
  }

  #session(id: string) {
    const group = this.#sessions.get(id);
    if (group && group.size > 1) throw new Error(`Multiple online sessions share ID ${id}`);
    return group?.values().next().value;
  }

  #unregister(id: string, peer: RegisteredSession["peer"]) {
    const group = this.#sessions.get(id);
    if (group?.delete(peer) && !group.size) this.#sessions.delete(id);
  }

  async sessions({ device, agent, includeOffline }: SessionsInput, signal: AbortSignal) {
    const devices = new Map<string, DeviceDescription>();
    const queries = [];
    for (const [peer, client] of this.#clients) {
      const { id } = client.device;
      if ((device && device !== id) || devices.has(id)) continue;
      devices.set(id, client.device);
      if (includeOffline) queries.push(this.#saved(peer, client.device, agent, signal));
    }
    const archived = await Promise.all(queries);
    const now = Date.now();
    const sessions = [];
    const errors = [];
    for (const [id, group] of this.#sessions) {
      const count = sessions.length;
      for (const { description, peer, lastActiveAt } of group.values()) {
        if (device && this.#clients.get(peer)?.device.id !== device) continue;
        if (agent && description.agent !== agent) continue;
        sessions.push({
          ...description,
          online: true,
          ...(lastActiveAt === undefined ? {} : { lastActive: lastActive(lastActiveAt, now) }),
        });
      }
      if (group.size > 1 && sessions.length > count)
        errors.push(`Multiple online sessions share ID ${id}`);
    }
    for (const result of archived) {
      errors.push(...result.errors);
      for (const { lastActiveAt, ...saved } of result.saved) {
        const group = this.#sessions.get(saved.id);
        if (
          group &&
          Array.from(group.values()).some(
            ({ peer, description }) =>
              description.agent === saved.agent &&
              this.#clients.get(peer)?.device.id === result.device.id,
          )
        )
          continue;
        sessions.push({
          ...saved,
          device: result.device.name,
          online: false,
          ...(lastActiveAt === undefined ? {} : { lastActive: lastActive(lastActiveAt, now) }),
        });
      }
    }
    return { sessions, devices: [...devices.values()], ...(errors.length ? { errors } : {}) };
  }

  async #saved(
    peer: RegisteredSession["peer"],
    device: DeviceDescription,
    agent: SessionsInput["agent"],
    signal: AbortSignal,
  ) {
    let saved: SavedSession[] = [];
    let errors: string[] = [];
    try {
      const result = await this.#send(
        peer,
        { type: "saved", id: this.#nextRequestId++, ...(agent ? { agent } : {}) },
        signal,
      );
      if (!("saved" in result)) throw new Error("Device returned no session list");
      saved = result.saved;
      errors = result.errors ?? [];
    } catch (error) {
      signal.throwIfAborted();
      errors = [error instanceof Error ? error.message : String(error)];
    }
    return {
      device,
      saved,
      errors: errors.map((message) => `${device.name}: ${message}`),
    };
  }

  async launch({ device, agent, cwd, mode, sessionId: target }: LaunchInput, signal: AbortSignal) {
    signal.throwIfAborted();
    if (target) {
      const current = this.#session(target);
      if (current) {
        if (
          current.description.agent !== agent ||
          this.#clients.get(current.peer)?.device.id !== device
        )
          throw new Error(`Session ${target} belongs to another agent or device`);
        return { session: current.description };
      }
      if ([...this.#launches.values()].some((l) => l.target === target))
        throw new Error(`Session ${target} is already opening`);
    }
    if (mode !== undefined && !["opencode", "dsh", "claude"].includes(agent))
      throw new Error(`The ${agent} launcher does not accept a mode`);
    const clients = [...this.#clients].filter(([, client]) => client.device.id === device);
    const connection = clients.find(([, client]) => client.launcher === agent) ?? clients[0];
    if (!connection) throw new Error(`Device ${device} is offline`);
    const [peer, client] = connection;
    const id = randomUUID();
    const request = { id, agent, cwd, mode, sessionId: target };
    const completion = Promise.withResolvers<string>();
    this.#launches.set(id, {
      peer,
      device,
      ...(target ? { target } : {}),
      ...(agent === "dsh" && client.launcher !== agent ? { request } : {}),
      resolve: completion.resolve,
      reject: completion.reject,
    });
    using _abort = addAbortListener(signal, () => completion.reject(abortError(signal)));
    try {
      void peer.send({ type: "launch", ...request }).catch(completion.reject);
      const sessionId = await completion.promise;
      signal.throwIfAborted();
      const session = this.#session(sessionId);
      if (!session) throw new Error(`Session ${sessionId} is offline`);
      if (
        session.description.agent !== agent ||
        this.#clients.get(session.peer)?.device.id !== device
      )
        throw new Error(`Session ${sessionId} belongs to another agent or device`);
      return { session: session.description };
    } finally {
      const launch = this.#launches.get(id);
      this.#launches.delete(id);
      await launch?.worker?.send({ type: "launchDone", id }).catch(() => {});
    }
  }

  async initialize(sessionId: string, signal: AbortSignal): Promise<InitializedSession> {
    const { inspection, inputs, globalAgents } = await this.#inspect(
      { type: "inspect", sessionId, environment: true },
      signal,
    );
    await this.#ackInputs(sessionId, inputs, signal);
    return {
      ...inspection,
      tools: inspection.tools.map(({ name, description }) => ({
        name,
        description: description.split("\n", 1)[0] ?? description,
      })),
      inputs,
      ...(globalAgents ? { globalAgents } : {}),
    };
  }

  async message(
    origin: Source,
    sessionId: string,
    message: MessageInput,
    signal: AbortSignal,
  ): Promise<ChatResult> {
    const result = await this.#request(
      sessionId,
      (id) => ({
        ...message,
        id,
        ...origin,
        sessionId,
      }),
      signal,
    );
    if ("session" in result && "inputs" in result) {
      await this.#ackInputs(sessionId, result.inputs, signal);
      return result;
    }
    throw new Error("Session returned no assistant message");
  }

  async tools(
    sessionId: string,
    names: string[] | undefined,
    signal: AbortSignal,
  ): Promise<InspectedSession> {
    const { inspection, inputs } = await this.#inspect(
      { type: "inspect", sessionId, ...(names ? { names } : {}) },
      signal,
    );
    await this.#ackInputs(sessionId, inputs, signal);
    return { ...inspection, inputs };
  }

  async call(
    origin: Source,
    sessionId: string,
    calls: ToolInput[],
    signal: AbortSignal,
  ): Promise<CallResult> {
    const toolCalls: ToolCall[] = calls.map((call) => ({
      type: "toolCall",
      id: `chappie-${randomUUID()}`,
      name: call.name,
      arguments: call.arguments,
    }));
    const result = await this.#request(
      sessionId,
      (id) => ({
        type: "call",
        id,
        ...origin,
        sessionId,
        calls: toolCalls,
        fileRecipient: origin.label,
      }),
      signal,
    );
    if ("toolResults" in result) {
      await this.#ackInputs(sessionId, result.inputs, signal);
      return result;
    }
    throw new Error("Session returned no tool results");
  }

  async history(sessionId: string, signal: AbortSignal) {
    const result = await this.#request(
      sessionId,
      (id) => ({ type: "history", id, sessionId }),
      signal,
    );
    if ("history" in result) return { sessionId, ...result };
    throw new Error("Session returned no history");
  }

  async readResource(uri: string, signal: AbortSignal): Promise<ResourceData> {
    const sessionId = resourceSessionId(uri);
    const result = await this.#request(
      sessionId,
      (id) => ({ type: "readResource", id, sessionId, uri }),
      signal,
    );
    if ("resource" in result) return result.resource;
    throw new Error("Session returned no resource");
  }

  deliveries(chatId: string): DeliveryRecord[] {
    return this.#state.deliveries(chatId);
  }

  acknowledge(deliveries: DeliveryRecord[], signal: AbortSignal): Promise<void> {
    return this.#state.acknowledge(deliveries, signal);
  }

  async request(request: ClientRequest, signal: AbortSignal): Promise<SessionResult> {
    if (request.type === "sessions") return this.sessions(request, signal);
    if (request.type === "launch") return this.launch(request, signal);
    const result = await this.#request(request.sessionId, (id) => ({ ...request, id }), signal);
    if ("inputs" in result) await this.#ackInputs(request.sessionId, result.inputs, signal);
    return result;
  }

  async #receive(
    peer: JsonLinePeer<SessionMessage, BrokerMessage>,
    message: SessionMessage,
  ): Promise<void> {
    switch (message.type) {
      case "client":
        this.#clients.set(peer, message);
        if (message.launcher) {
          for (const launch of this.#launches.values()) {
            if (launch.device !== message.device.id || launch.request?.agent !== message.launcher)
              continue;
            const request = launch.request;
            delete launch.request;
            launch.worker = peer;
            void peer.send({ type: "launch", ...request }).catch(launch.reject);
          }
        }
        break;
      case "launching": {
        const launch = this.#launches.get(message.id);
        if (launch) launch.worker = peer;
        else await peer.send({ type: "launchDone", id: message.id });
        break;
      }
      case "launched": {
        const launch = this.#launches.get(message.id);
        if (
          !launch ||
          (launch.worker !== peer && this.#clients.get(peer)?.device.id !== launch.device)
        )
          break;
        if ("error" in message) launch.reject(new Error(message.error));
        else if (launch.target && launch.target !== message.sessionId)
          launch.reject(new Error(`Expected session ${launch.target}, got ${message.sessionId}`));
        else {
          launch.sessionId = message.sessionId;
          if (this.#sessions.has(message.sessionId)) launch.resolve(message.sessionId);
        }
        break;
      }
      case "request": {
        let relays = this.#relays.get(peer);
        if (!relays) {
          relays = new Map();
          this.#relays.set(peer, relays);
        }
        const controller = new AbortController();
        relays.set(message.id, controller);
        void this.request(message.request, controller.signal)
          .then(
            async (result) => {
              const deliveries = this.#state.deliveries(message.clientId);
              await peer.send({
                ...result,
                type: "response",
                id: message.id,
                ...(deliveries.length ? { deliveries } : {}),
              });
              await this.#state.acknowledge(deliveries, controller.signal);
            },
            (error: unknown) =>
              peer.send({
                type: "response",
                id: message.id,
                error: error instanceof Error ? error.message : String(error),
              }),
          )
          .finally(() => relays.delete(message.id))
          .catch(() => {});
        break;
      }
      case "resources":
        for (const resource of message.resources) this.#resources.set(resource.uri, peer);
        break;
      case "cancelRequest":
        this.#relays.get(peer)?.get(message.id)?.abort(new Error("Request cancelled"));
        break;
      case "sync": {
        const group =
          this.#sessions.get(message.session.id) ??
          new Map<RegisteredSession["peer"], RegisteredSession>();
        this.#sessions.set(message.session.id, group);
        group.set(peer, {
          description: message.session,
          lastActiveAt: message.lastActiveAt,
          peer,
        });
        for (const launch of this.#launches.values())
          if (launch.sessionId === message.session.id) launch.resolve(message.session.id);
        await peer.send({
          type: "synced",
          id: message.id,
          sessionId: message.session.id,
        });
        break;
      }
      case "unregister": {
        this.#unregister(message.sessionId, peer);
        break;
      }
      case "delivery":
        await this.#state.addDelivery(message.delivery);
        await peer.send({ type: "stored", id: message.delivery.id });
        break;
      case "result": {
        const pending = this.#pending.get(message.id);
        if (!pending || pending.peer !== peer) break;
        this.#finishRequest(message.id, pending);
        if ("error" in message) pending.reject(new Error(message.error));
        else {
          const { type: _type, id: _id, ...result } = message;
          pending.resolve(result);
        }
        break;
      }
    }
  }

  async #inspect(
    request: Extract<ClientRequest, { type: "inspect" }>,
    signal: AbortSignal,
  ): Promise<Extract<SessionResult, { inspection: SessionInspection }>> {
    const result = await this.#request(request.sessionId, (id) => ({ ...request, id }), signal);
    if ("inspection" in result) return result;
    throw new Error("Session returned no inspection");
  }

  async #ackInputs(sessionId: string, inputs: SessionInput[], signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    if (inputs.length === 0) return;
    const session = this.#session(sessionId);
    if (!session) throw new Error(`Session ${sessionId} is offline`);
    await session.peer.send({
      type: "ackInputs",
      sessionId,
      ids: inputs.map(({ id }) => id),
    });
  }

  async #request(
    sessionId: string,
    message: (id: number) => BrokerMessage & { id: number },
    signal: AbortSignal,
  ): Promise<SessionResult> {
    if (signal.aborted) throw abortError(signal);
    const id = this.#nextRequestId++;
    const request = message(id);
    const peer =
      request.type === "readResource"
        ? this.#resources.get(request.uri)
        : this.#session(sessionId)?.peer;
    if (!peer)
      throw new Error(
        request.type === "readResource"
          ? `Resource unavailable: ${request.uri}`
          : `Session ${sessionId} is offline`,
      );
    return this.#send(peer, request, signal);
  }

  async #send(
    peer: RegisteredSession["peer"],
    request: BrokerMessage & { id: number },
    signal: AbortSignal,
  ) {
    signal.throwIfAborted();
    const { id } = request;
    const completion = Promise.withResolvers<SessionResult>();
    const onAbort = (): void => {
      const pending = this.#pending.get(id);
      if (!pending) return;
      void pending.peer
        .send({
          type: "cancel",
          id,
          reason: abortError(signal).message,
        })
        .catch(() => {});
      this.#finishRequest(id, pending);
      pending.reject(abortError(signal));
    };
    const pending: PendingRequest = {
      peer,
      resolve: completion.resolve,
      reject: completion.reject,
      signal,
      onAbort,
    };
    this.#pending.set(id, pending);
    signal.addEventListener("abort", onAbort, { once: true });
    void peer.send(request).catch((error: unknown) => {
      this.#finishRequest(id, pending);
      pending.reject(error instanceof Error ? error : new Error(String(error)));
    });
    return completion.promise;
  }

  #finishRequest(id: number, pending: PendingRequest): void {
    this.#pending.delete(id);
    pending.signal.removeEventListener("abort", pending.onAbort);
  }

  #removePeer(peer: JsonLinePeer<SessionMessage, BrokerMessage>): void {
    this.#clients.delete(peer);
    for (const launch of this.#launches.values())
      if ((launch.worker ?? launch.peer) === peer)
        launch.reject(new Error("Session launcher disconnected"));
    for (const controller of this.#relays.get(peer)?.values() ?? []) {
      controller.abort(new Error("Session disconnected"));
    }
    this.#relays.delete(peer);
    for (const [uri, owner] of this.#resources) {
      if (owner === peer) this.#resources.delete(uri);
    }
    for (const id of this.#sessions.keys()) this.#unregister(id, peer);
    for (const [id, pending] of this.#pending) {
      if (pending.peer !== peer) continue;
      this.#finishRequest(id, pending);
      pending.reject(new Error("Session disconnected"));
    }
  }
}

function abortError(signal: AbortSignal): Error {
  return signal.reason instanceof Error
    ? signal.reason
    : new Error(typeof signal.reason === "string" ? signal.reason : "Request cancelled");
}
