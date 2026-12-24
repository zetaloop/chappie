import { createHash } from "node:crypto";
import { once } from "node:events";
import { lstat, unlink } from "node:fs/promises";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";

import type { Source } from "./activity.ts";
import type { DeviceDescription } from "./client.ts";
import type { ConnectionStatus } from "./connection.ts";
import type { DeliveryRecord } from "./delivery.ts";
import type { TransferDetails } from "./files.ts";
import type { SkillInfo, ToolCall, ToolInfo, ToolResultMessage, UserMessage } from "./host.ts";
import type { LaunchInput, LaunchRequest, SessionsInput } from "./launch.ts";
import type { ResourceData, ResourceDescriptor } from "./resources.ts";

const defaultPort = 24274;

export interface SessionDescription {
  id: string;
  agent: string;
  model?: string;
  cwd: string;
  device: string;
  name?: string;
  activity?:
    | { type: "call"; tools: string[] }
    | { type: "chat" }
    | { type: "generation"; kinds: string[] };
}

export interface SavedSession {
  id: string;
  agent: LaunchInput["agent"];
  cwd: string;
  model: string;
  name?: string;
  lastActiveAt?: number;
}

export interface SessionInspection {
  session: SessionDescription;
  tools: ToolInfo[];
  skills?: SkillInfo[];
}

export interface ModelRequest {
  kind: string;
  input: unknown;
}

export type SessionInput = {
  id: string;
  sessionId: string;
} & ({ message: UserMessage } | { request: ModelRequest });

export interface ChatResult {
  session: SessionDescription;
  inputs: SessionInput[];
  cancelled?: string;
}

export interface CallResult extends ChatResult {
  toolResults: ToolResultMessage[];
}

export type SessionResult = (
  | {
      inspection: SessionInspection;
      inputs: SessionInput[];
      globalAgents?: { path: string };
    }
  | ChatResult
  | CallResult
  | {
      sessions: (SessionDescription & { online: boolean; lastActive?: string })[];
      devices: DeviceDescription[];
      errors?: string[];
    }
  | { saved: SavedSession[]; errors?: string[] }
  | { session: SessionDescription }
  | { history: string; cwd: string }
  | { resource: ResourceData }
  | { transfer: TransferDetails }
  | { error: string }
) & { deliveries?: DeliveryRecord[] };

export type MessageInput =
  | { type: "chat"; text: string; replyTo?: string }
  | { type: "exit"; text: string };

export type SessionRequest =
  | {
      type: "inspect";
      sessionId: string;
      names?: string[];
      environment?: boolean;
    }
  | { type: "history"; sessionId: string }
  | { type: "readResource"; sessionId: string; uri: string; offset?: number }
  | { type: "export"; sessionId: string; paths: string[] }
  | {
      type: "copy";
      sessionId: string;
      resources: ResourceDescriptor[];
      paths: string[];
      overwrite?: boolean;
    }
  | (MessageInput & { sessionId: string } & Source)
  | ({
      type: "call";
      sessionId: string;
      calls: ToolCall[];
      fileRecipient?: string;
    } & Source);

export type ClientRequest =
  | SessionRequest
  | ({ type: "sessions" } & SessionsInput)
  | ({ type: "launch" } & LaunchInput);

export type SessionMessage =
  | {
      type: "client";
      device: DeviceDescription;
      launcher?: LaunchInput["agent"];
    }
  | { type: "launching"; id: string }
  | ({ type: "launched"; id: string } & ({ sessionId: string } | { error: string }))
  | {
      type: "sync";
      id: number;
      session: SessionDescription;
      lastActiveAt?: number;
    }
  | { type: "unregister"; sessionId: string }
  | { type: "resources"; resources: ResourceDescriptor[] }
  | { type: "delivery"; delivery: DeliveryRecord }
  | { type: "request"; id: number; clientId: string; request: ClientRequest }
  | { type: "cancelRequest"; id: number }
  | ({ type: "result"; id: number } & SessionResult);

export type BrokerMessage =
  | { type: "saved"; id: number; agent?: LaunchInput["agent"] }
  | ({ type: "launch" } & LaunchRequest)
  | { type: "launchDone"; id: string }
  | { type: "synced"; id: number; sessionId: string }
  | { type: "stored"; id: string }
  | { type: "cancel"; id: number; reason: string }
  | (SessionRequest & { id: number })
  | ({ type: "response"; id: number } & SessionResult)
  | { type: "ackInputs"; sessionId: string; ids: string[] };

export function ipcEndpoint(root: string): string {
  const directory = resolve(root);
  if (process.platform !== "win32") return join(directory, "broker.sock");
  const identity = directory.replaceAll("\\", "/").toLowerCase();
  return String.raw`\\.\pipe\chappie-${createHash("sha256").update(identity).digest("hex").slice(0, 16)}`;
}

export class JsonLinePeer<Incoming, Outgoing> {
  readonly #socket: Socket;
  #closed = false;

  constructor(
    socket: Socket,
    onMessage: (message: Incoming) => Promise<void> | void,
    onClose: () => void,
  ) {
    this.#socket = socket;
    const lines = createInterface({ input: socket, crlfDelay: Infinity });
    lines.on("line", (line) => {
      if (!line || socket.readableEnded) return;
      void Promise.resolve()
        .then(() => onMessage(JSON.parse(line) as Incoming))
        .catch((error: unknown) =>
          socket.destroy(error instanceof Error ? error : new Error(String(error))),
        );
    });
    lines.on("error", () => socket.destroy());
    socket.once("close", () => {
      lines.close();
      this.#closed = true;
      onClose();
    });
    socket.on("error", () => {});
  }

  get closed(): boolean {
    return this.#closed;
  }

  send(message: Outgoing): Promise<void> {
    const line = `${JSON.stringify(message)}\n`;
    return new Promise<void>((resolveWrite, rejectWrite) => {
      if (this.#closed) {
        rejectWrite(new Error("Chappie IPC connection is closed"));
        return;
      }
      this.#socket.write(line, (error) => {
        if (error) rejectWrite(error);
        else resolveWrite();
      });
    });
  }

  close(): void {
    if (!this.#closed) this.#socket.end();
  }
}

export class IpcServer {
  readonly #endpoint: string;
  readonly #onMessage: (
    peer: JsonLinePeer<SessionMessage, BrokerMessage>,
    message: SessionMessage,
  ) => Promise<void> | void;
  readonly #onClose: (peer: JsonLinePeer<SessionMessage, BrokerMessage>) => void;
  readonly #peers = new Set<JsonLinePeer<SessionMessage, BrokerMessage>>();
  readonly #servers = new Set<Server>();

  constructor(
    directory: string,
    onMessage: (
      peer: JsonLinePeer<SessionMessage, BrokerMessage>,
      message: SessionMessage,
    ) => Promise<void> | void,
    onClose: (peer: JsonLinePeer<SessionMessage, BrokerMessage>) => void,
  ) {
    this.#endpoint = ipcEndpoint(directory);
    this.#onMessage = onMessage;
    this.#onClose = onClose;
  }

  async start(network: boolean | number = false): Promise<void> {
    if (this.#servers.size > 0) return;
    if (process.platform !== "win32") await prepareUnixSocket(this.#endpoint);
    try {
      const local = this.#createServer();
      await once(local.listen(this.#endpoint), "listening");
      this.#servers.add(local);
      if (!network) return;

      const remote = this.#createServer();
      await once(remote.listen(network === true ? defaultPort : network), "listening");
      this.#servers.add(remote);
    } catch (error) {
      await this.close();
      throw error;
    }
  }

  async close(): Promise<void> {
    for (const peer of this.#peers) peer.close();
    this.#peers.clear();
    const servers = [...this.#servers];
    this.#servers.clear();
    await Promise.all(servers.map(closeServer));
  }

  #createServer(): Server {
    return createServer((socket) => {
      let peer: JsonLinePeer<SessionMessage, BrokerMessage>;
      peer = new JsonLinePeer(
        socket,
        (message) => this.#onMessage(peer, message),
        () => {
          this.#peers.delete(peer);
          this.#onClose(peer);
        },
      );
      this.#peers.add(peer);
    });
  }
}

export interface ConnectionCallbacks {
  onOpen(): Promise<void> | void;
  onMessage(message: BrokerMessage): Promise<void> | void;
  onClose(error: Error): void;
  onStatus?(status: ConnectionStatus): void;
}

export class IpcClient {
  readonly #endpoint: string;
  readonly #remote: string | undefined;
  readonly #callbacks: ConnectionCallbacks;
  #peer: JsonLinePeer<BrokerMessage, SessionMessage> | undefined;
  #opening: Promise<void> | undefined;
  #controller: AbortController | undefined;
  #retry: NodeJS.Timeout | undefined;
  #closed = false;
  #keepAlive = false;

  constructor(directory: string, remote: string | undefined, callbacks: ConnectionCallbacks) {
    this.#endpoint = ipcEndpoint(directory);
    this.#remote = remote;
    this.#callbacks = callbacks;
  }

  get connected(): boolean {
    return this.#peer !== undefined && !this.#peer.closed;
  }

  get status(): ConnectionStatus {
    if (this.#opening) return "connecting";
    if (this.connected) return this.#remote ? "remote" : "local";
    return "disconnected";
  }

  start(keepAlive = false): void {
    this.#keepAlive = keepAlive;
    void this.connect().catch(() => {});
  }

  connect(): Promise<void> {
    if (this.#closed) return Promise.reject(new Error("Chappie IPC client is closed"));
    if (this.connected) return Promise.resolve();
    if (this.#opening) return this.#opening;
    clearTimeout(this.#retry);
    this.#retry = undefined;
    const controller = new AbortController();
    this.#controller = controller;
    this.#opening = this.#open(controller.signal).finally(() => {
      this.#opening = undefined;
      if (this.#controller === controller) this.#controller = undefined;
      if (!this.#closed) this.#callbacks.onStatus?.(this.status);
    });
    this.#callbacks.onStatus?.(this.status);
    return this.#opening;
  }

  send(message: SessionMessage): Promise<void> {
    const peer = this.#peer;
    if (!peer || peer.closed)
      return Promise.reject(new Error("Not connected to the Chappie broker"));
    return peer.send(message);
  }

  close(): void {
    this.#closed = true;
    clearTimeout(this.#retry);
    this.#retry = undefined;
    this.#controller?.abort(new Error("Chappie IPC client is closed"));
    this.#controller = undefined;
    this.#peer?.close();
    this.#peer = undefined;
  }

  async #open(signal: AbortSignal): Promise<void> {
    let socket: Socket | undefined;
    let failure = new Error("Chappie disconnected");
    try {
      socket = this.#remote
        ? createConnection(networkEndpoint(this.#remote))
        : createConnection(this.#endpoint);
      await once(socket, "connect", { signal });
    } catch (error) {
      socket?.destroy();
      this.#scheduleReconnect();
      signal.throwIfAborted();
      throw error;
    }

    let peer: JsonLinePeer<BrokerMessage, SessionMessage>;
    peer = new JsonLinePeer(
      socket,
      (message) => this.#callbacks.onMessage(message),
      () => {
        if (this.#peer !== peer) return;
        this.#peer = undefined;
        if (!this.#closed) {
          this.#callbacks.onClose(failure);
          this.#scheduleReconnect();
          this.#callbacks.onStatus?.(this.status);
        }
      },
    );
    this.#peer = peer;
    try {
      await this.#callbacks.onOpen();
    } catch (error) {
      failure = error instanceof Error ? error : new Error(String(error));
      peer.close();
      throw failure;
    }
  }

  #scheduleReconnect(): void {
    if (this.#closed || this.#retry) return;
    this.#retry = setTimeout(() => {
      this.#retry = undefined;
      void this.connect().catch(() => {});
    }, 500);
    if (!this.#keepAlive) this.#retry.unref();
  }
}

function closeServer(server: Server): Promise<void> {
  return new Promise<void>((resolveClose, rejectClose) =>
    server.close((error) => (error ? rejectClose(error) : resolveClose())),
  );
}

interface NetworkEndpoint {
  host: string;
  port: number;
}

function networkEndpoint(value: string): NetworkEndpoint {
  const url = new URL(`tcp://${value}`);
  if (url.username || url.password || url.pathname || url.search || url.hash)
    throw new Error(`Invalid Chappie broker address: ${value}`);
  const host = url.hostname.startsWith("[") ? url.hostname.slice(1, -1) : url.hostname;
  if (!host) throw new Error(`Invalid Chappie broker address: ${value}`);
  return { host, port: url.port ? Number(url.port) : defaultPort };
}

export async function prepareUnixSocket(endpoint: string): Promise<void> {
  try {
    if (!(await lstat(endpoint)).isSocket()) return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }

  if (await endpointAcceptsConnections(endpoint)) {
    const error = new Error(`Chappie is already listening at ${endpoint}`) as NodeJS.ErrnoException;
    error.code = "EADDRINUSE";
    throw error;
  }
  await unlink(endpoint);
}

function endpointAcceptsConnections(endpoint: string): Promise<boolean> {
  return new Promise<boolean>((resolveProbe, rejectProbe) => {
    const socket = createConnection(endpoint);
    socket.once("connect", () => {
      socket.destroy();
      resolveProbe(true);
    });
    socket.once("error", (error: NodeJS.ErrnoException) => {
      socket.destroy();
      if (error.code === "ECONNREFUSED" || error.code === "ENOENT") resolveProbe(false);
      else rejectProbe(error);
    });
  });
}
