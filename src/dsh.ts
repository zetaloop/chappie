import { hostname } from "node:os";
import { ReadableStream } from "node:stream/web";

import type { Context } from "@deepseek-ai/cordis";
import type { Agent } from "@deepseek-ai/dsh-agent";
import type {} from "@deepseek-ai/dsh-agent-preset-registry";
import type {} from "@deepseek-ai/dsh-attachment";
import {
  type ContentBlock,
  createUserMessage,
  type GenerateOptions,
  LlmAdapter,
  type LlmResolvedModelInfo,
  type StreamChunk,
  ToolCallId,
  type UserMessage,
} from "@deepseek-ai/dsh-llm";
import type { SessionEvent } from "@deepseek-ai/dsh-session";
import type {} from "@deepseek-ai/dsh-session-query";
import type {} from "@deepseek-ai/dsh-session-title";
import type {} from "@deepseek-ai/dsh-skill";
import type {} from "@deepseek-ai/dsh-tools";
import type {} from "@deepseek-ai/dsh-working-directory";
import * as z from "zod";

import { hasContent } from "./activity.ts";
import { type Config, readConfig } from "./config.ts";
import { desktopLaunch } from "./dsh-launch.ts";
import { historyText } from "./history.ts";
import type { Content, Host, Output, ToolResultMessage } from "./host.ts";
import type { SessionInput } from "./ipc.ts";
import { localTools } from "./local.ts";
import { createMessage, ProviderOutput, type StreamEvent, type StreamMessage } from "./provider.ts";
import { Session } from "./session.ts";

declare module "@deepseek-ai/dsh-llm" {
  interface MessageSourceMap {
    chappie: { kind: "chappie" };
  }
}

const remote: LlmResolvedModelInfo = {
  provider: "chappie",
  id: "remote",
  name: "Remote",
  inputModalities: ["text", "image"],
  context: { contextWindow: 1_000_000_000 },
};

class DshSession implements Host {
  readonly session: Session;
  readonly agent: Agent;
  readonly ctx: Context;
  incoming: SessionInput[] = [];
  output?: Output;
  pending = Promise.resolve();
  #results: ToolResultMessage[] = [];

  constructor(ctx: Context, agent: Agent, config: Config) {
    this.ctx = ctx;
    this.agent = agent;
    this.session = new Session(this, config);
    this.session.update();
  }

  describe() {
    const { id, model, session } = this.agent;
    const selected = model.current();
    const name = this.ctx.get("sessionTitle")?.get(session)?.title;
    return {
      id,
      agent: "dsh",
      device: hostname(),
      cwd: this.ctx.workingDirectory.get(session),
      ...(name ? { name } : {}),
      ...(selected ? { model: `${selected.provider}/${selected.model}` } : {}),
    };
  }
  active() {
    return this.agent.model.current()?.provider === "chappie";
  }
  isIdle() {
    return this.agent.status === "idle";
  }
  async environment(signal: AbortSignal) {
    const registry =
      this.ctx.get("agentPresets")?.serviceFor(this.agent, "skills") ?? this.ctx.get("skills");
    const skills = await registry?.list({
      cwd: this.describe().cwd,
      scope: this.agent,
      signal,
    });
    return {
      skills: (skills ?? [])
        .filter((skill) => skill.invocation.modelInvocable)
        .map(({ name, description, path }) => ({
          name,
          description,
          ...(path ? { sourceInfo: { path } } : {}),
        })),
    };
  }
  async lastActiveAt() {
    using cut = await this.ctx.sessionQuery.observeSession(this.agent.id, {
      projectionMode: "none",
    });
    return cut.events.findLast((event) => {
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
    })?.time;
  }
  async history(signal: AbortSignal) {
    using cut = await this.ctx.sessionQuery.observeSession(this.agent.id, {
      signal,
      projectionMode: "none",
    });
    return historyText(
      cut.events.flatMap((event): unknown[] => {
        switch (event.type) {
          case "user/message":
            return [{ time: event.time, ...event.data }];
          case "assistant/message":
          case "tool/result":
          case "developer/message":
          case "system/message":
            return [{ time: event.time, ...event.data.message }];
          default:
            return [];
        }
      }),
    );
  }
  inputs() {
    return this.incoming.splice(0);
  }
  resetInputs() {
    this.incoming = [];
  }
  wake() {
    this.agent.followup(createUserMessage({ content: [], source: { kind: "chappie" } }));
  }
  abort() {
    this.agent.cancel({ kind: "hook", reason: "Remote request cancelled" }, { keepInbox: true });
  }

  async content(blocks: readonly ContentBlock[]): Promise<Content[]> {
    const out: Content[] = [];
    for (const block of blocks) {
      switch (block.type) {
        case "image": {
          const { data, ref } = await this.ctx.attachments.readImage(block.attachment);
          out.push({
            type: "image",
            data: Buffer.from(data).toString("base64"),
            mimeType: ref.mediaType,
          });
          break;
        }
        case "file":
          out.push({
            type: "text",
            text: this.ctx.llm.fileRequestText(block.attachment),
          });
          break;
        case "text":
          out.push(block);
          break;
      }
    }
    return out;
  }
  input(message: UserMessage) {
    if (!this.active() || message.source.kind !== "user") return;
    const target = this.incoming;
    const timestamp = Date.now();
    this.session.touch(timestamp);
    this.enqueue(async () => {
      target.push({
        id: message.id,
        sessionId: this.agent.id,
        message: {
          role: "user",
          timestamp,
          content: await this.content(message.content),
        },
      });
    });
  }
  enqueue(action: () => Promise<void> | void) {
    this.pending = this.pending.then(action).catch((error) => {
      this.session.complete(this.output?.message, [], String(error));
      this.ctx.logger.error(error);
    });
  }
  event(event: SessionEvent) {
    switch (event.type) {
      case "model/selection":
      case "session/title":
      case "working-directory/change":
        this.session.update();
        break;
      case "tool/result": {
        const { message, meta } = event.data;
        const call = this.output?.message.content.find(
          (c) => c.type === "toolCall" && c.id === message.toolCallId,
        );
        if (call?.type !== "toolCall") break;
        this.enqueue(async () => {
          this.#results.push({
            toolCallId: call.id,
            toolName: call.name,
            content: await this.content(message.content),
            isError: !!message.isError,
            details: meta,
          });
        });
        break;
      }
      case "step/end":
        this.enqueue(() => {
          if (this.output) this.session.complete(this.output.message, this.#results);
          this.#results = [];
          delete this.output;
        });
        break;
      case "turn/end": {
        const { reason } = event.data;
        if (reason.kind !== "completed")
          this.enqueue(() =>
            this.session.settled(reason.kind === "error" ? reason.error.message : reason.kind),
          );
        break;
      }
    }
  }

  async *stream(options: GenerateOptions<string>): AsyncIterable<StreamChunk> {
    await this.pending;
    const { signal, ...input } = options;
    signal?.throwIfAborted();
    let output: Output | undefined;
    const stream = new ReadableStream<StreamChunk>({
      start: (controller) => {
        const response = new ProviderOutput(
          createMessage({ api: "chappie", provider: remote.provider, id: remote.id }, "stop"),
          {
            push: (event) => writeChunk(event, (chunk) => controller.enqueue(chunk)),
            end: () => controller.close(),
          },
          signal,
        );
        output = response;
        if (!options.purpose) this.output = response;
        void (
          options.purpose
            ? this.session.generate(response, { kind: options.purpose, input })
            : this.session.start(response, options.tools ?? [])
        ).catch((error) => response.fail(error));
      },
    });
    try {
      yield* stream.values({ preventCancel: true });
    } finally {
      if (!output?.closed) output?.fail(new Error("DSH model request ended"), true);
    }
  }
}

function writeChunk(event: StreamEvent<StreamMessage>, push: (chunk: StreamChunk) => void) {
  switch (event.type) {
    case "text_start":
      push({
        type: "block-start",
        index: event.contentIndex,
        blockType: "text",
      });
      break;
    case "text_delta":
      push({
        type: "text-delta",
        index: event.contentIndex,
        text: event.delta,
      });
      break;
    case "text_end":
      push({
        type: "block-end",
        index: event.contentIndex,
        block: { type: "text", text: event.content },
      });
      break;
    case "toolcall_start":
      push({
        type: "block-start",
        index: event.contentIndex,
        blockType: "tool-call",
      });
      break;
    case "toolcall_end": {
      const { name, arguments: args } = event.toolCall;
      const id = ToolCallId(event.toolCall.id),
        json = JSON.stringify(args);
      push({
        type: "tool-call-delta",
        index: event.contentIndex,
        name,
        id,
        argumentsDelta: json,
      });
      push({
        type: "block-end",
        index: event.contentIndex,
        block: { type: "tool-call", id, name, arguments: json },
      });
      break;
    }
    case "done":
      push({
        type: "finish",
        reason: { kind: event.reason === "toolUse" ? "tool-calls" : "stop" },
      });
      break;
    case "error":
      push({
        type: "finish",
        reason: {
          kind: event.reason,
          failure: {
            code: "CHAPPIE",
            message: event.error.errorMessage ?? "Remote request failed",
          },
        },
      });
      break;
  }
}

export const inject = ["llm", "agents", "workingDirectory", "sessionQuery", "attachments"];

export async function apply(ctx: Context) {
  const config = await readConfig();
  ctx.inject(["connection", "sessionController"], (ctx) => desktopLaunch(ctx, config));
  const sessions = new Map<string, DshSession>();
  const attach = (agent: Agent) => sessions.set(agent.id, new DshSession(ctx, agent, config));
  for (const agent of ctx.agents.list()) attach(agent);
  ctx.on("agent/created", ({ agent }) => {
    attach(agent);
  });
  ctx.on("agent/disposed", ({ agent }) => {
    sessions.get(agent.id)?.session.close();
    sessions.delete(agent.id);
  });
  ctx.on("agent/inbox/inserted", ({ agent, message }) => sessions.get(agent.id)?.input(message));
  ctx.on("session/event", (session, event) => sessions.get(session.id)?.event(event));
  ctx.on("agent/status", ({ agent, status }) => {
    const state = sessions.get(agent.id);
    if (state && status === "idle") state.enqueue(() => state.session.settled());
  });
  ctx.effect(() => () => {
    for (const state of sessions.values()) state.session.close();
  });
  ctx.inject(["tools"], (ctx) => {
    const failures = new WeakSet<object>();
    // DSH passes the same arguments object to execute and presentationMeta.
    const views = new WeakMap<object, object>();
    ctx.on("tools/execute", async (exec, next) => {
      const result = await next();
      if (result.isError || !failures.delete(exec)) return result;
      const { content, meta, additionalContexts } = result;
      const message = content
        .flatMap((block) => (block.type === "text" ? [block.text] : []))
        .join("\n");
      return {
        isError: true,
        error: { message },
        content,
        ...(meta !== undefined ? { meta } : {}),
        ...(additionalContexts ? { additionalContexts } : {}),
      };
    });
    for (const definition of localTools(config)) {
      ctx.tools.register({
        name: definition.name,
        description: definition.description,
        parameters: z.toJSONSchema(definition.parameters),
        output: {
          schema: {
            type: "object",
            properties: { content: { type: "array" }, details: {} },
            required: ["content"],
          },
          render: (_args, value: unknown) => (value as { content: ContentBlock[] }).content,
          presentationMeta(args, value) {
            const meta = views.get(args as object);
            views.delete(args as object);
            return (meta ?? (value as Record<string, unknown>).details ?? null) as typeof value;
          },
        },
        async execute(args, exec) {
          const { agent, signal } = exec;
          const session = agent && sessions.get(agent.id)?.session;
          if (!session) throw new Error("DSH tool call has no live Chappie session");
          const { content, details, isError } = await definition.execute(session, args, signal, {
            display: (meta) => views.set(args as object, meta),
          });
          if (isError) failures.add(exec);
          return {
            content: await ctx.attachments.admitPromptContent(
              content.map((block) => {
                if (block.type === "text") return block;
                const mediaType = ctx.attachments.imageLimits.mediaTypes.find(
                  (type) => type === block.mimeType,
                );
                if (!mediaType) throw new Error(`Unsupported image type: ${block.mimeType}`);
                return { type: "image", mediaType, data: block.data };
              }),
            ),
            ...(details === undefined ? {} : { details }),
          };
        },
      });
    }
  });
  ctx.llm.registerAdapter(
    ["chappie"],
    new (class extends LlmAdapter {
      override providerInfo() {
        return { id: "chappie", name: "Chappie" };
      }
      override async listModels() {
        return [remote];
      }
      override async resolveModel() {
        return remote;
      }
      override stream(options: GenerateOptions<string>) {
        const state = options.sessionId && sessions.get(options.sessionId);
        if (!state) throw new Error("DSH model request has no live Chappie session");
        return state.stream(options);
      }
    })(),
  );
}
