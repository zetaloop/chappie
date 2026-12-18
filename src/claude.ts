import { randomUUID } from "node:crypto";
import { access, open } from "node:fs/promises";
import { createServer, type ServerResponse } from "node:http";
import { homedir, hostname } from "node:os";
import { join } from "node:path";

import { hasContent } from "./activity.ts";
import { listenClaudeTools } from "./claude-tools.ts";
import { readConfig } from "./config.ts";
import type { Content, Environment, Host, Output, ToolResultMessage } from "./host.ts";
import type { SessionInput } from "./ipc.ts";
import { createMessage, ProviderOutput, type StreamEvent, type StreamMessage } from "./provider.ts";
import { Session } from "./session.ts";

interface Block {
  type: string;
  text?: string;
  source?: { type: string; data: string; media_type: string };
  tool_use_id?: string;
  is_error?: boolean;
  content?: string | Block[];
}

interface Messages {
  stream?: boolean;
  tools?: {
    name: string;
    description?: string;
    input_schema: Record<string, unknown>;
  }[];
}

function content(blocks: string | Block[]): Content[] {
  if (typeof blocks === "string") return [{ type: "text", text: blocks }];
  return blocks.flatMap((b): Content[] =>
    b.type === "text" && b.text !== undefined
      ? [{ type: "text", text: b.text }]
      : b.type === "image" && b.source?.type === "base64"
        ? [
            {
              type: "image",
              mimeType: b.source.media_type,
              data: b.source.data,
            },
          ]
        : [],
  );
}

function stream(res: ServerResponse, event: StreamEvent<StreamMessage>): void {
  const emit = (type: string, fields: Record<string, unknown>) =>
    res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`);
  switch (event.type) {
    case "start":
      emit("message_start", {
        message: {
          id: `msg_${randomUUID()}`,
          type: "message",
          role: "assistant",
          model: "remote",
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 0, output_tokens: 0 },
        },
      });
      break;
    case "text_start":
      emit("content_block_start", {
        index: event.contentIndex,
        content_block: { type: "text", text: "" },
      });
      break;
    case "text_delta":
      emit("content_block_delta", {
        index: event.contentIndex,
        delta: { type: "text_delta", text: event.delta },
      });
      break;
    case "toolcall_start": {
      const call = event.partial.content[event.contentIndex];
      if (call?.type === "toolCall")
        emit("content_block_start", {
          index: event.contentIndex,
          content_block: {
            type: "tool_use",
            id: call.id,
            name: call.name,
            input: {},
          },
        });
      break;
    }
    case "toolcall_delta":
      emit("content_block_delta", {
        index: event.contentIndex,
        delta: { type: "input_json_delta", partial_json: event.delta },
      });
      break;
    case "toolcall_end":
    case "text_end":
      emit("content_block_stop", { index: event.contentIndex });
      break;
    case "done":
      emit("message_delta", {
        delta: {
          stop_reason: event.reason === "toolUse" ? "tool_use" : "end_turn",
          stop_sequence: null,
        },
        usage: { output_tokens: 0 },
      });
      emit("message_stop", {});
      break;
    case "error":
      emit("error", {
        error: { type: "api_error", message: event.error.errorMessage },
      });
      break;
  }
}

function messageOutput(res: ServerResponse, streaming: boolean) {
  const message = createMessage({ api: "chappie", provider: "chappie", id: "remote" }, "stop");
  const usage = { input_tokens: 0, output_tokens: 0 };
  let heartbeat: NodeJS.Timeout | undefined;
  const output = new ProviderOutput<StreamMessage>(message, {
    push(event) {
      if (res.destroyed || res.writableEnded) return;
      if (streaming) {
        if (event.type === "start") {
          res.setHeader("content-type", "text/event-stream");
          heartbeat = setInterval(
            () => res.write('event: ping\ndata: {"type":"ping"}\n\n'),
            15_000,
          );
        }
        stream(res, event);
      } else if (event.type === "done") {
        res.setHeader("content-type", "application/json");
        res.write(
          JSON.stringify({
            type: "message",
            id: `msg_${randomUUID()}`,
            role: "assistant",
            model: "remote",
            content: message.content.map((block) =>
              block.type === "toolCall"
                ? {
                    type: "tool_use",
                    id: block.id,
                    name: block.name,
                    input: block.arguments,
                  }
                : block,
            ),
            stop_reason: event.reason === "toolUse" ? "tool_use" : "end_turn",
            stop_sequence: null,
            usage,
          }),
        );
      } else if (event.type === "error") {
        res.writeHead(400, { "content-type": "application/json" });
        res.write(
          JSON.stringify({
            type: "error",
            error: {
              type: "invalid_request_error",
              message: event.error.errorMessage,
            },
          }),
        );
      }
    },
    end() {
      clearInterval(heartbeat);
      res.end();
    },
  });
  res.once("close", () => output.fail(new Error("Claude Code request ended"), true));
  return output;
}

function complete(blocks: Block[], error?: string) {
  if (!output) return;
  const calls = new Map(
    output.message.content.flatMap((block) =>
      block.type === "toolCall" ? [[block.id, block.name] as const] : [],
    ),
  );
  const results: ToolResultMessage[] = [];
  for (const block of blocks) {
    if (block.type !== "tool_result" || !block.tool_use_id) continue;
    const name = calls.get(block.tool_use_id);
    if (!name) continue;
    results.push({
      toolCallId: block.tool_use_id,
      toolName: name,
      isError: !!block.is_error,
      content: content(block.content ?? ""),
      details: localDetails.get(block.tool_use_id),
    });
  }
  session.complete(output.message, results, error);
  output = undefined;
  localDetails.clear();
}

let [id = "", cwd = "", model = ""] = process.argv.slice(2);
if (!id || !cwd || !model) throw new Error("Missing Claude Code session");
let bound = false;
let turn: string | undefined;
let output: Output | undefined;
const incoming: SessionInput[] = [];
const localDetails = new Map<string, unknown>();
const pending = new Map<number, PromiseWithResolvers<unknown> & { parts?: string[] }>();
let next = 0;
function command<T>(method: string, signal?: AbortSignal, payload?: string) {
  signal?.throwIfAborted();
  const id = ++next,
    waiter = Promise.withResolvers<unknown>();
  const abort = () => waiter.reject(signal?.reason);
  pending.set(id, waiter);
  signal?.addEventListener("abort", abort, { once: true });
  process.stdout.write(`${JSON.stringify({ id, method, payload })}\n`);
  return waiter.promise.finally(() => {
    pending.delete(id);
    signal?.removeEventListener("abort", abort);
  }) as Promise<T>;
}

const host: Host = {
  describe: () => ({
    id,
    cwd,
    model,
    agent: "claude",
    device: hostname(),
  }),
  active: () => bound && model === "remote",
  isIdle: () => !turn,
  async environment(signal): Promise<Environment> {
    const skills = await command<{ name: string; source: string }[]>("environment", signal);
    const path = join(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude"), "CLAUDE.md");
    return {
      skills: skills.map(({ name, source }) => ({ name, sourceInfo: source })),
      ...((await access(path).then(
        () => true,
        () => false,
      ))
        ? { globalAgents: { path } }
        : {}),
    };
  },
  history: (signal) => command<string>("history", signal),
  async lastActiveAt() {
    // The mod exposes the current branch's UUIDs, but only the transcript has timestamps.
    const { path, leaf } = await command<{ path: string; leaf?: string }>("transcript");
    if (!path || !leaf) return;
    const file = await open(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    if (!file) return;
    await using transcript = file;
    const times = new Map<string, number>();
    for await (const line of transcript.readLines()) {
      const row = JSON.parse(line);
      if (!row.uuid || row.isSidechain) continue;
      const work =
        !row.isMeta &&
        !row.isCompactSummary &&
        !row.isApiErrorMessage &&
        (row.type === "assistant" || (row.type === "user" && row.origin?.kind !== "plugin")) &&
        hasContent(row.message?.content);
      const time = work ? Date.parse(row.timestamp) : times.get(row.parentUuid);
      if (row.uuid === leaf) return time;
      if (time) times.set(row.uuid, time);
    }
  },
  inputs: () => incoming.splice(0),
  resetInputs() {
    incoming.length = 0;
  },
  wake: () => command<void>("wake"),
  abort: () => command<void>("abort"),
};
const session = new Session(host, await readConfig());
const local = await listenClaudeTools(session, (id, details) => {
  if (output?.message.content.some((block) => block.type === "toolCall" && block.id === id))
    localDetails.set(id, details);
});
const secret = randomUUID();
const server = createServer(async (req, res) => {
  const prefix = `/${secret}/`;
  if (req.method !== "POST" || !req.url?.startsWith(prefix)) {
    res.writeHead(404).end();
    return;
  }
  try {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const [operation, payload] = req.url.slice(prefix.length).split("?payload=");
    const controller = new AbortController();
    res.once("close", () => controller.abort());
    const data = JSON.parse(
      payload
        ? await command<string>("payload", controller.signal, payload)
        : Buffer.concat(chunks).toString(),
    );
    switch (operation) {
      case "session":
        if (id !== data.id || model !== data.model) {
          output = undefined;
          localDetails.clear();
          turn = undefined;
        }
        ({ id, cwd, model } = data);
        session.update();
        break;
      case "reply": {
        const waiting = pending.get(data.id);
        if (!waiting) throw new Error("Claude Code request has ended");
        if (data.error) waiting.reject(new Error(data.error));
        else if (typeof data.part === "string") {
          waiting.parts ??= [];
          waiting.parts.push(data.part);
        } else
          waiting.resolve(waiting.parts ? waiting.parts.concat(data.value).join("") : data.value);
        break;
      }
      case "input":
        if (host.active()) {
          session.touch();
          incoming.push({
            id: randomUUID(),
            sessionId: session.id,
            message: {
              role: "user",
              content: data.content,
              timestamp: Date.now(),
            },
          });
        }
        break;
      case "start":
        if (data.turnId) turn = data.turnId;
        if (!bound) {
          bound = true;
          session.update();
          if (data.prompt) session.touch();
        }
        break;
      case "batch":
        if (turn === data.turnId) complete(data.results);
        break;
      case "end":
        if (turn !== data.turnId) break;
        turn = undefined;
        complete(data.results, data.error);
        await session.settled(data.error);
        break;
      case "tokens":
        throw new Error("Remote has no Claude token counter");
      case "messages":
      case "generation": {
        const input = data as Messages;
        if (!host.active()) throw new Error("Remote is not selected in this session");
        const response = messageOutput(res, input.stream === true);
        if (operation === "generation") {
          await session.generate(response, { kind: "generation", input });
          return;
        }
        const catalog = (input.tools ?? []).map((t) => ({
          name: t.name,
          description: t.description ?? "",
          parameters: t.input_schema,
        }));
        output = response;
        await session.start(response, catalog);
        return;
      }
      default:
        res.writeHead(404).end();
        return;
    }
    res.end();
  } catch (error) {
    if (!res.headersSent) res.writeHead(400, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        type: "error",
        error: {
          type: "invalid_request_error",
          message: error instanceof Error ? error.message : String(error),
        },
      }),
    );
  }
});
server.listen(0, "127.0.0.1", () => {
  const address = server.address();
  if (!address || typeof address === "string")
    throw new Error("Claude Code connection has no port");
  process.stdout.write(
    `${JSON.stringify({ url: `http://127.0.0.1:${address.port}/${secret}` })}\n`,
  );
  session.update();
});
function close() {
  session.close();
  for (const listener of [server, local]) {
    listener.close();
    listener.closeAllConnections();
  }
}
process.once("SIGTERM", close);
process.once("SIGINT", close);
