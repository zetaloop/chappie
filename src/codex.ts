import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, watch } from "node:fs";
import { access, mkdir, readFile, realpath } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { homedir, hostname } from "node:os";
import { basename, join } from "node:path";

import mime from "mime";

import { hasContent } from "./activity.ts";
import { AppServer, type RpcMessage } from "./appserver.ts";
import { type Config, readConfig } from "./config.ts";
import { historyText } from "./history.ts";
import type { Content, Environment, Host, Output, ToolResultMessage } from "./host.ts";
import type { SessionInput } from "./ipc.ts";
import { localTools } from "./local.ts";
import {
  ResponsesOutput,
  type ResponsesRequest,
  responseContent,
  responseTools,
} from "./responses.ts";
import { openThreads, turnEvents } from "./rollout.ts";
import { Session } from "./session.ts";

const codexHome = await realpath(process.env.CODEX_HOME ?? join(homedir(), ".codex"));
const directory = join(codexHome, "thread-writer-locks");

interface RequestMetadata {
  request_kind?: string;
  thread_source?: string;
  turn_id?: string;
}

interface Thread {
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

interface Item extends Timing {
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

interface Turn {
  id: string;
  status: string;
  items: Item[];
  completedAt?: number | null;
  error?: { message: string } | null;
}

interface Page<T> {
  data: T[];
  nextCursor: string | null;
}

class RequestError extends Error {}

function parseObject(text: string): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw new RequestError(error instanceof Error ? error.message : String(error), {
      cause: error,
    });
  }
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new RequestError("A JSON object is required");
  return value as Record<string, unknown>;
}

async function* loaded(connection: AppServer): AsyncGenerator<string> {
  let cursor: string | null = null;
  do {
    const page: Page<string> = await connection.request(
      "thread/loaded/list",
      cursor ? { cursor } : {},
    );
    yield* page.data;
    cursor = page.nextCursor;
  } while (cursor);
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

class CodexSession implements Host {
  readonly session: Session;
  readonly tools;
  readonly connection: AppServer;
  readonly direct: boolean;
  readonly #writers: () => Promise<Set<string>>;
  readonly #watch = new AbortController();
  readonly #inputs = new Map<string, SessionInput>();
  readonly #seenInputs = new Set<string>();
  readonly #results = new Map<string, Item>();
  #attached = false;
  #wake: { id: string; signal: AbortSignal } | undefined;
  #queued = Promise.resolve();
  thread: Thread;
  turn: string | undefined;
  output: Output | undefined;

  constructor(
    thread: Thread,
    connection: AppServer,
    config: Config,
    writers: () => Promise<Set<string>>,
  ) {
    this.thread = thread;
    this.connection = connection;
    this.#writers = writers;
    this.direct = thread.status.type !== "notLoaded";
    this.session = new Session(this, config);
    this.tools = localTools(config);
  }

  async observe(path: string) {
    for await (const event of turnEvents(path, this.#watch.signal)) {
      if (event.type === "task_started") this.turn = event.turn_id;
      else if (event.turn_id === this.turn) {
        await this.settled({
          id: event.turn_id,
          status:
            event.type === "turn_aborted" ? "interrupted" : event.error ? "failed" : "completed",
          error: event.error ?? null,
          items: [],
        });
      }
    }
  }

  close() {
    this.#watch.abort();
    this.session.close();
    return this.#queued;
  }

  describe() {
    return {
      id: this.thread.id,
      agent: "codex",
      cwd: this.thread.cwd,
      device: hostname(),
      ...(this.thread.name ? { name: this.thread.name } : {}),
      ...(this.thread.model ? { model: `${this.thread.modelProvider}/${this.thread.model}` } : {}),
    };
  }

  active(): boolean {
    return (
      this.thread.modelProvider === "chappie" &&
      !this.#watch.signal.aborted &&
      (this.direct ? this.thread.status.type !== "notLoaded" : Boolean(this.thread.path))
    );
  }

  isIdle(): boolean {
    if (!this.direct) return !this.turn;
    return this.thread.status.type === "idle" || this.thread.status.type === "systemError";
  }

  async environment(signal: AbortSignal): Promise<Environment> {
    const result = await this.connection.request<{
      data: { skills: { name: string; description: string; path: string }[] }[];
    }>("skills/list", { cwds: [this.thread.cwd] }, signal);
    const path = join(codexHome, "AGENTS.md");
    let globalAgents: { path: string } | undefined;
    try {
      await access(path);
      globalAgents = { path };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    return {
      skills: result.data.flatMap((entry) => entry.skills),
      ...(globalAgents ? { globalAgents } : {}),
    };
  }

  async lastActiveAt() {
    let cursor: string | null = null;
    do {
      let page: Page<Turn>;
      try {
        page = await this.connection.request("thread/turns/list", {
          threadId: this.thread.id,
          itemsView: "full",
          limit: 1,
          cursor,
        });
      } catch (error) {
        // A thread has no readable rollout until the first user message.
        if (!cursor && !this.thread.preview && (error as { code?: number }).code === -32600) return;
        throw error;
      }
      for (const turn of page.data) {
        const time = turnActivity(turn.items);
        if (time) return time;
      }
      cursor = page.nextCursor;
    } while (cursor);
  }

  async history(signal: AbortSignal): Promise<string> {
    const turns: Turn[] = [];
    let cursor: string | null = null;
    do {
      const page: Page<Turn> = await this.connection.request(
        "thread/turns/list",
        {
          threadId: this.thread.id,
          itemsView: "full",
          sortDirection: "asc",
          ...(cursor ? { cursor } : {}),
        },
        signal,
      );
      turns.push(...page.data);
      cursor = page.nextCursor;
    } while (cursor);
    return historyText(turns);
  }

  inputs(): SessionInput[] {
    const inputs = [...this.#inputs.values()];
    this.#inputs.clear();
    return inputs;
  }

  resetInputs(): void {
    this.#inputs.clear();
  }

  async wake(signal: AbortSignal): Promise<void> {
    const threadId = this.thread.id;
    if (this.direct) {
      const result = await this.connection.request<{ turn: Turn }>("turn/start", {
        threadId,
        input: [],
      });
      this.turn = result.turn.id;
      return;
    }
    const pending = this.#queued.then(() => this.#enqueue(signal));
    this.#queued = pending.catch(() => {});
    return pending;
  }

  async #enqueue(signal: AbortSignal) {
    const threadId = this.thread.id;
    const [ids, page] = await Promise.all([
      this.#writers(),
      this.connection.request<Page<Turn>>(
        "thread/turns/list",
        { threadId, limit: 1, itemsView: "notLoaded" },
        signal,
      ),
    ]);
    if (!ids.has(threadId)) throw new Error("This conversation is no longer open in Codex.");
    // A different app-server also calls an unfinished turn interrupted, without an end time.
    const last = page.data[0];
    if (last?.status === "interrupted" && last.completedAt != null)
      throw new Error(
        "This conversation was stopped in Codex. Send a message in Codex to resume it.",
      );
    if (signal.aborted || this.turn) return;
    const wake = { id: randomUUID(), signal };
    this.#wake = wake;
    const { queuedSubmission } = await this.connection.request<{
      queuedSubmission: { id: string };
    }>("thread/queue/add", {
      threadId,
      input: [{ type: "text", text: "" }],
      clientUserMessageId: wake.id,
    });
    if (!signal.aborted) await once(signal, "abort");
    if (this.#wake !== wake) return;
    const { deleted } = await this.connection.request<{ deleted: boolean }>("thread/queue/delete", {
      threadId,
      queuedSubmissionId: queuedSubmission.id,
    });
    if (deleted) this.#wake = undefined;
  }

  async abort(): Promise<void> {
    if (this.direct && this.turn)
      await this.connection.request("turn/interrupt", {
        threadId: this.thread.id,
        turnId: this.turn,
      });
  }

  async item(item: Item): Promise<void> {
    if (!this.active()) return;
    if (
      this.output?.message.content.some((call) => call.type === "toolCall" && call.id === item.id)
    )
      this.#results.set(item.id, item);
    const id = item.id;
    if (item.type === "userMessage" && hasContent(item.content) && !this.#seenInputs.has(id)) {
      this.#seenInputs.add(id);
      this.session.touch(item.completedAtMs ?? item.startedAtMs ?? Date.now());
      this.#inputs.set(id, {
        id,
        sessionId: this.thread.id,
        message: {
          role: "user",
          timestamp: Date.now(),
          content: await itemContent(item),
        },
      });
    }
  }

  async respond(
    request: ResponsesRequest,
    context: RequestMetadata | undefined,
    response: ServerResponse,
    signal: AbortSignal,
  ): Promise<void> {
    if (context?.request_kind === "turn" && context.turn_id) this.turn = context.turn_id;
    if (this.direct && !this.#attached) {
      // A new thread is materialized before its first provider request.
      const result = await this.connection.request<{ thread: Thread }>("thread/resume", {
        threadId: this.thread.id,
        excludeTurns: true,
      });
      this.thread = result.thread;
    }
    if (!this.direct || !this.#attached) {
      const {
        data: [turn],
      } = await this.connection.request<Page<Turn>>(
        "thread/turns/list",
        {
          threadId: this.thread.id,
          limit: 1,
          itemsView: "full",
        },
        signal,
      );
      if (turn && (this.turn ? turn.id === this.turn : turn.status === "inProgress")) {
        this.turn = turn.id;
        for (const item of turn.items) {
          if (this.#wake && item.clientId === this.#wake.id) {
            const cancelled = this.#wake.signal.aborted;
            this.#wake = undefined;
            if (cancelled) {
              const output = new ResponsesOutput(request, [], response, signal);
              output.begin();
              output.done();
              return;
            }
          }
          await this.item(item);
        }
      }
      this.#attached = true;
    }
    const previous = this.output;
    if (previous) {
      const results: ToolResultMessage[] = [];
      for (const call of previous.message.content) {
        if (call.type !== "toolCall") continue;
        const item = request.input?.findLast(
          (item) =>
            item.call_id === call.id &&
            (item.type === "function_call_output" || item.type === "custom_tool_call_output"),
        );
        if (!item) throw new Error(`Codex returned no output for ${call.name} (${call.id})`);
        const native = this.#results.get(call.id);
        const content = responseContent(item.output);
        // Codex can prepend a timing block to the MCP result shown to the model.
        const offset =
          native?.type === "mcpToolCall" && native.result
            ? content.length - native.result.content.length
            : 0;
        results.push({
          toolCallId: call.id,
          toolName: call.name,
          content,
          ...(offset > 0 && { contentOffset: offset }),
          isError: itemFailed(native),
          ...itemDetails(call.name, native),
        });
      }
      this.session.complete(previous.message, results);
      this.output = undefined;
      this.#results.clear();
    }
    const kind = context?.request_kind;
    if (kind === "compaction") {
      const output = new ResponsesOutput(request, [], response, signal);
      try {
        await this.session.generate(output, { kind, input: request });
      } catch (error) {
        output.fail(error);
      }
      return;
    }
    const catalog = responseTools(request.tools ?? []).map((tool) => {
      const local = ["chappie", "mcp__chappie"].includes(tool.wire.namespace ?? "")
        ? this.tools.find((definition) => definition.name === tool.wire.name)
        : undefined;
      return local ? { ...tool, name: local.name } : tool;
    });
    const output = new ResponsesOutput(request, catalog, response, signal);
    this.output = output;
    try {
      await this.session.start(
        output,
        catalog.map(({ wire: _wire, ...tool }) => tool),
      );
    } catch (error) {
      output.fail(error);
    }
  }

  async settled(turn: Turn): Promise<void> {
    this.thread.status = { type: "idle" };
    this.turn = undefined;
    const output = this.output;
    if (output) {
      if (!output.closed)
        output.fail(
          new Error(turn.error?.message ?? "Codex turn ended"),
          turn.status === "interrupted",
        );
      const results = await Promise.all(
        output.message.content
          .flatMap((call) => (call.type === "toolCall" ? [call] : []))
          .map(async (call): Promise<ToolResultMessage> => {
            const item = this.#results.get(call.id);
            return {
              toolCallId: call.id,
              toolName: call.name,
              content: item
                ? await itemContent(item)
                : [
                    {
                      type: "text",
                      text: turn.error?.message ?? `Codex turn ${turn.status}`,
                    },
                  ],
              isError: !item || item.status === "inProgress" || itemFailed(item),
              ...itemDetails(call.name, item),
            };
          }),
      );
      this.session.complete(
        output.message,
        results,
        turn.status === "completed"
          ? undefined
          : (turn.error?.message ?? `Codex turn ${turn.status}`),
      );
      this.output = undefined;
    }
    this.#results.clear();
    this.#seenInputs.clear();
    await this.session.settled(turn.error ? new Error(turn.error.message) : undefined);
  }
}

function itemDetails(nativeName: string, item: Item | undefined) {
  if (item?.type === "commandExecution")
    return {
      origin: { source: "codex", nativeName, category: "shell" },
      details: { exitCode: item.exitCode },
    };
  if (item?.type === "fileChange")
    return {
      origin: { source: "codex", nativeName, category: "edit" },
      details: { changes: item.changes },
    };
  return { details: item?.result?._meta?.details };
}

function itemFailed(item: Item | undefined): boolean {
  return Boolean(
    item &&
    (["failed", "declined", "interrupted"].includes(item.status ?? "") ||
      item.success === false ||
      (typeof item.exitCode === "number" && item.exitCode !== 0)),
  );
}

async function image(path: string): Promise<Content> {
  return {
    type: "image",
    data: (await readFile(path)).toString("base64"),
    mimeType: mime.getType(path) ?? "image/png",
  };
}

async function itemContent(item: Item): Promise<Content[]> {
  let content: Content[];
  switch (item.type) {
    case "userMessage":
      content = (
        await Promise.all(
          (item.content ?? []).map(async (block): Promise<Content[]> => {
            if (block.type === "text" && typeof block.text === "string")
              return [{ type: "text", text: block.text }];
            if (block.type === "localImage" && typeof block.path === "string")
              return [await image(block.path)];
            if (block.type === "image" && typeof block.url === "string")
              return responseContent([{ type: "input_image", image_url: block.url }]);
            return [{ type: "text", text: JSON.stringify(block) }];
          }),
        )
      ).flat();
      break;
    case "agentMessage":
      content = [{ type: "text", text: item.text ?? "" }];
      break;
    case "functionCallOutput":
      content = responseContent(item.output);
      break;
    case "mcpToolCall":
      if (item.result) {
        content = responseContent(item.result.content);
      } else {
        content = [{ type: "text", text: JSON.stringify(item.error) ?? "" }];
      }
      break;
    case "commandExecution":
      content = [{ type: "text", text: item.aggregatedOutput ?? "" }];
      break;
    case "imageView":
      if (typeof item.path !== "string") throw new Error("Codex image item has no path");
      content = [await image(item.path)];
      break;
    case "dynamicToolCall":
      content = responseContent(item.contentItems ?? []);
      break;
    default:
      return [{ type: "text", text: JSON.stringify(item) }];
  }
  return content;
}

export async function serveCodex(): Promise<void> {
  const config = await readConfig();
  const appServer = config.codex?.appServer ?? "unix://";
  const sessions = new Map<string, CodexSession>();
  const clients = new Map<ServerResponse, number>();
  const stopped = Promise.withResolvers<void>();
  const stop = (): void => stopped.resolve();
  let rpc: AppServer | undefined;
  let connecting: Promise<void> | undefined;
  let reader: AppServer | undefined;
  let starting: Promise<void> | undefined;
  let events = Promise.resolve();
  let scanning = Promise.resolve();
  function remove(id: string) {
    void sessions.get(id)?.close();
    sessions.delete(id);
  }
  function register(thread: Thread, connection: AppServer): CodexSession {
    let state = sessions.get(thread.id);
    if (
      state &&
      (state.connection !== connection ||
        state.direct !== (thread.status.type !== "notLoaded") ||
        (!state.direct &&
          (state.thread.path !== thread.path ||
            state.thread.modelProvider !== thread.modelProvider)))
    ) {
      remove(thread.id);
      state = undefined;
    }
    if (state) state.thread = thread;
    else {
      state = new CodexSession(thread, connection, config, writers);
      sessions.set(thread.id, state);
      if (!state.direct && thread.path && state.active()) {
        void state.observe(thread.path).catch((error: unknown) => {
          if (sessions.get(thread.id) !== state) return;
          remove(thread.id);
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") console.error(error);
        });
      }
    }
    state.session.update();
    return state;
  }
  function disconnected(connection: AppServer): void {
    if (connection === rpc) rpc = undefined;
    if (connection === reader) {
      reader = undefined;
      starting = undefined;
    }
    let rediscover = false;
    for (const [id, state] of sessions)
      if (state.connection === connection) {
        rediscover ||= !state.direct;
        remove(id);
      }
    if (rediscover && clients.size) scan();
  }
  async function readThread(connection: AppServer, threadId: string) {
    const { thread } = await connection.request<{ thread: Thread }>("thread/read", { threadId });
    return thread;
  }
  async function connect() {
    if (!config.codex?.appServer) {
      try {
        await access(join(codexHome, "app-server-control", "app-server-control.sock"));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
        throw error;
      }
    }
    const connection = new AppServer((message) => {
      events = events
        .then(async () => {
          await connecting;
          if (rpc === connection) await receive(message, connection);
        })
        .catch((error: unknown) => console.error(error));
    });
    if (!clients.size) return;
    rpc = connection;
    void connection.closed.then(() => disconnected(connection));
    await connection.connect(appServer);
    for await (const threadId of loaded(connection)) {
      try {
        register(await readThread(connection, threadId), connection);
      } catch (error) {
        console.error(error);
      }
    }
  }
  function attach() {
    if (!rpc)
      connecting ??= connect()
        .catch((error: unknown) => console.error(error))
        .finally(() => {
          connecting = undefined;
        });
    return connecting;
  }
  async function localServer(): Promise<AppServer> {
    if (rpc && !connecting && !config.codex?.appServer) return rpc;
    if (!clients.size) throw new RequestError("Codex client disconnected");
    if (!reader) {
      const connection = new AppServer(() => {});
      reader = connection;
      void connection.closed.then(() => disconnected(connection));
      starting = connection.start().catch((error: unknown) => {
        connection.close();
        throw error;
      });
    }
    const connection = reader;
    await starting;
    return connection;
  }
  function writers() {
    return openThreads(directory, new Set(clients.values()));
  }
  function scan() {
    scanning = scanning
      .then(async () => {
        const ids = await writers();
        for (const [id, state] of sessions) if (!state.direct && !ids.has(id)) remove(id);
        for (const id of ids) {
          if (!clients.size) return;
          if (sessions.has(id)) continue;
          const connection = await localServer();
          try {
            const thread = await readThread(connection, id);
            if (
              thread.modelProvider !== "chappie" ||
              (thread.threadSource && thread.threadSource !== "user") ||
              (typeof thread.source === "object" && thread.source?.subAgent)
            )
              continue;
            if (clients.size && !sessions.has(id)) register(thread, connection);
          } catch (error) {
            // A new thread can own a writer before its first message is persisted.
            if ((error as { code?: number }).code !== -32600 && clients.size) console.error(error);
          }
        }
      })
      .catch((error: unknown) => {
        if (clients.size) console.error(error);
      });
  }
  async function get(threadId: string): Promise<CodexSession> {
    const current = sessions.get(threadId);
    if (current) return current;
    void attach();
    const local = await writers();
    if (!local.has(threadId)) await connecting;
    const existing = sessions.get(threadId);
    if (existing) return existing;
    const connection = (connecting ? undefined : rpc) ?? (await localServer());
    const thread = await readThread(connection, threadId);
    if (thread.status.type === "notLoaded" && !local.has(threadId))
      throw new RequestError(`No connected Codex client owns thread ${threadId}`);
    return sessions.get(threadId) ?? register(thread, connection);
  }
  async function receive(message: RpcMessage, connection: AppServer): Promise<void> {
    const params = message.params;
    if (!params) return;
    if (message.id !== undefined) return;
    if (message.method === "thread/started") {
      const thread = params.thread as Thread;
      register(thread, connection);
      return;
    }
    if (typeof params.threadId !== "string") return;
    const state = sessions.get(params.threadId);
    if (!state || state.connection !== connection) return;
    if (!state.direct && message.method !== "thread/name/updated") return;
    switch (message.method) {
      case "thread/settings/updated": {
        const settings = params.threadSettings as {
          cwd: string;
          model: string;
          modelProvider: string;
        };
        Object.assign(state.thread, settings);
        state.session.update();
        break;
      }
      case "thread/name/updated":
        state.thread.name = typeof params.threadName === "string" ? params.threadName : null;
        state.session.update();
        break;
      case "thread/status/changed":
        state.thread.status = params.status as Thread["status"];
        state.session.update();
        break;
      case "thread/closed":
      case "thread/archived":
      case "thread/deleted":
        remove(params.threadId);
        break;
      case "turn/started":
        state.turn = (params.turn as Turn).id;
        state.thread.status = { type: "active" };
        break;
      case "turn/completed":
        await state.settled(params.turn as Turn);
        break;
      case "item/started":
      case "item/completed":
        await state.item(params.item as Item);
        break;
    }
  }
  const server = createServer((request, response) => {
    void handle(request, response).catch((error: unknown) => {
      // Codex displays HTTP 400 bodies and treats them as terminal errors.
      const status = error instanceof RequestError ? 400 : 500;
      if (status === 500) console.error(error);
      if (response.headersSent) response.destroy(error instanceof Error ? error : undefined);
      else {
        response.writeHead(status, { "Content-Type": "application/json" });
        response.end(
          JSON.stringify({
            error: {
              type: status === 400 ? "invalid_request_error" : "server_error",
              message: error instanceof Error ? error.message : String(error),
            },
          }),
        );
      }
    });
  });
  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const { pathname: route, searchParams } = new URL(request.url ?? "/", "http://localhost");
    const controller = new AbortController();
    response.on("close", () => {
      if (!response.writableEnded) controller.abort(new Error("Codex request cancelled"));
    });
    if (request.method === "GET" && route === "/client") {
      const pid = Number(searchParams.get("pid"));
      if (!Number.isSafeInteger(pid) || pid <= 0)
        throw new RequestError("Expected a Codex process ID");
      clients.set(response, pid);
      void attach();
      scan();
      response.once("close", () => {
        clients.delete(response);
        if (clients.size === 0) stop();
        else scan();
      });
      response.writeHead(200);
      response.flushHeaders();
      return;
    }
    if (request.method === "GET" && route === "/") {
      response.setHeader("Content-Type", "application/json");
      response.end(JSON.stringify({ name: "chappie", codexHome, appServer }));
      return;
    }
    if (request.method !== "POST")
      throw new RequestError(`Unsupported Chappie request: ${request.method} ${route}`);
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = parseObject(Buffer.concat(chunks).toString("utf8"));
    if (route === "/v1/responses") {
      const payload = body as unknown as ResponsesRequest;
      const metadata = payload.client_metadata?.["x-codex-turn-metadata"];
      const context = metadata ? (parseObject(metadata) as RequestMetadata) : undefined;
      // Memory consolidation processes history across sessions.
      if (context?.thread_source === "memory_consolidation")
        throw new RequestError("Background memory generation is not supported by Chappie");
      const threadId = request.headers["thread-id"];
      if (typeof threadId !== "string")
        throw new RequestError("Codex did not provide a thread-id header");
      let state = await get(threadId);
      if (state.direct) await events;
      if (!state.active())
        state = register(await readThread(state.connection, threadId), state.connection);
      if (!state.active()) throw new RequestError("Chappie is not active for this session");
      await state.respond(payload, context, response, controller.signal);
      return;
    }
    if (route === "/resource") {
      if (typeof body.threadId !== "string" || typeof body.uri !== "string")
        throw new RequestError("Resource requests require threadId and uri");
      const state = await get(body.threadId);
      const resource = await state.session.resource(body.uri, controller.signal);
      response.setHeader("Content-Type", "application/json");
      response.end(JSON.stringify(resource));
      return;
    }
    if (route.startsWith("/tools/")) {
      if (typeof body.threadId !== "string")
        throw new RequestError("Codex did not provide threadId metadata");
      const state = await get(body.threadId);
      const name = decodeURIComponent(route.slice("/tools/".length));
      const tool = state.tools.find((tool) => tool.name === name);
      if (!tool) throw new RequestError(`Unknown Chappie tool: ${name}`);
      const result = await tool.execute(state.session, body.arguments, controller.signal);
      response.setHeader("Content-Type", "application/json");
      response.end(JSON.stringify(result));
      return;
    }
    throw new RequestError(`Unknown Chappie endpoint: ${route}`);
  }
  try {
    try {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(config.codex?.port ?? 24275, "127.0.0.1", resolve);
      });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EADDRINUSE") throw error;
      const response = await fetch(`http://127.0.0.1:${config.codex?.port ?? 24275}`);
      const service = (await response.json()) as {
        name?: string;
        codexHome?: string;
        appServer?: string;
      };
      if (!response.ok || service.name !== "chappie") throw error;
      if (service.codexHome !== codexHome || service.appServer !== appServer)
        throw new Error(
          `Chappie port ${config.codex?.port ?? 24275} is serving another Codex connection: ${service.codexHome} (${service.appServer})`,
        );
      process.send?.({ ready: true });
      return;
    }
    await mkdir(directory, { recursive: true });
    const watcher = watch(directory, (_event, file) => {
      if (file?.endsWith(".lock") && !existsSync(join(directory, file))) {
        const id = basename(file, ".lock");
        if (sessions.get(id)?.direct === false) remove(id);
      }
      scan();
    });
    watcher.on("error", console.error);
    process.send?.({ ready: true });
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    await stopped.promise;
    watcher.close();
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  } finally {
    clients.clear();
    await Promise.all(Array.from(sessions.values(), (state) => state.close()));
    rpc?.close();
    reader?.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}
