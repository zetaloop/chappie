import { randomUUID } from "node:crypto";
import { access } from "node:fs/promises";
import { hostname } from "node:os";
import { resolve } from "node:path";

import type { AssistantMessage, UserContentBlock } from "@oh-my-pi/pi-ai";
import { createAssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { toolWireSchema } from "@oh-my-pi/pi-ai/utils/schema/wire";
import type {
  ExtensionAPI,
  ExtensionContext,
  ProviderConfig,
} from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import type { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { resolveSessionMediaPath } from "@oh-my-pi/pi-coding-agent/utils/media-file";
import { jsx } from "@oh-my-pi/pi-tui";
import { getAgentDir } from "@oh-my-pi/pi-utils";
import mime from "mime";
import * as z from "zod";

import { branchActivity, hasContent } from "./activity.ts";
import { getDirectory, readConfig } from "./config.ts";
import { historyText } from "./history.ts";
import type { Content, Host } from "./host.ts";
import { ipcEndpoint, type SessionInput } from "./ipc.ts";
import { localTools } from "./local.ts";
import { resultRows, toolHeading } from "./presentation.ts";
import { createMessage, ProviderOutput } from "./provider.ts";
import { Session } from "./session.ts";

function invocation(name: string, args: unknown, expanded: boolean, details?: unknown) {
  const { action, note, text } = toolHeading(name, args, expanded, details);
  const title = jsx("text", {
    spans: [
      { t: name, s: "toolTitle strong" },
      ...(action ? [{ t: ` ${action}`, s: "accent" }] : []),
      ...(note ? [{ t: `  ${note}`, s: "muted" }] : []),
    ],
  });
  if (text !== undefined)
    return [title, expanded ? jsx("md", { text }) : jsx("text", { text, lines: 5 })];
  return expanded
    ? [title, jsx("code", { lang: "json", text: JSON.stringify(args, null, 2) })]
    : [title];
}

export default async function chappie(omp: ExtensionAPI): Promise<void> {
  const config = await readConfig();
  let context: ExtensionContext | undefined;
  let inputCursor: string | null = null;
  let manager: SessionManager | undefined;
  let unsubscribe: (() => void) | undefined;
  const current = (): ExtensionContext => {
    if (!context) throw new Error("Session has not started");
    return context;
  };
  function content(blocks: UserContentBlock[]): Content[] {
    const store = current().sessionManager;
    return blocks.flatMap((block): Content[] => {
      if (block.type === "text" || block.type === "image") return [block];
      let path = block.sourcePath && resolveSessionMediaPath(block.sourcePath, store);
      if (block.type === "audio" && !path) {
        path = store.putBlobSync(Buffer.from(block.data, "base64"), {
          extension: mime.getExtension(block.mimeType) ?? "bin",
        }).displayPath;
      }
      const file = { path: path ?? block.sourcePath, mime: block.mimeType };
      return [
        { type: "text", text: JSON.stringify({ file }) },
        ...(block.type === "video" && block.preview ? [block.preview] : []),
      ];
    });
  }
  const host: Host = {
    describe() {
      const ctx = current();
      const name = ctx.sessionManager.getSessionName();
      return {
        id: ctx.sessionManager.getSessionId(),
        agent: "omp",
        cwd: ctx.cwd,
        device: hostname(),
        ...(ctx.model ? { model: `${ctx.model.provider}/${ctx.model.id}` } : {}),
        ...(name ? { name } : {}),
      };
    },
    active: () => context?.model?.provider === "chappie",
    lastActiveAt: () => branchActivity(current().sessionManager),
    isIdle: () => current().isIdle(),
    async environment() {
      const path = resolve(getAgentDir(), "AGENTS.md");
      let globalAgents: { path: string } | undefined;
      try {
        await access(path);
        globalAgents = { path };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      return {
        skills: omp.getCommands().filter((command) => command.source === "skill"),
        ...(globalAgents ? { globalAgents } : {}),
      };
    },
    async history() {
      return historyText(current().sessionManager.getBranch());
    },
    inputs() {
      const store = current().sessionManager;
      const leafId = store.getLeafId();
      if (leafId === inputCursor) return [];
      const entries = [];
      let entry = store.getLeafEntry();
      while (entry && entry.id !== inputCursor) {
        entries.push(entry);
        entry = entry.parentId ? store.getEntry(entry.parentId) : undefined;
      }
      const changedBranch = inputCursor !== null && !entry;
      inputCursor = leafId;
      if (changedBranch) {
        session.resetInputs();
        return [];
      }
      const inputs: SessionInput[] = [];
      for (const entry of entries.reverse()) {
        if (
          entry.type !== "message" ||
          entry.message.role !== "user" ||
          entry.message.attribution === "agent"
        )
          continue;
        const message = entry.message;
        inputs.push({
          id: entry.id,
          sessionId: store.getSessionId(),
          message: {
            ...message,
            content:
              typeof message.content === "string" ? message.content : content(message.content),
          },
        });
      }
      return inputs;
    },
    resetInputs() {
      inputCursor = context?.sessionManager.getLeafId() ?? null;
    },
    wake() {
      // Agent prompts run before_agent_start; hidden continuations skip tool preparation.
      return omp.sendUserMessage("", { attribution: "agent" });
    },
    abort: () => current().abort(),
    status(status) {
      const { ui } = current();
      ui.setStatus(
        "chappie",
        status === undefined
          ? undefined
          : ui.theme.fg(
              status === "xx" ? "error" : status === ".." ? "dim" : "success",
              `chp:${status}`,
            ),
      );
    },
    notify(message, type, activity) {
      omp.appendEntry("chappie.notice", { message, type, ...activity });
      context?.ui.notify(message, type);
    },
  };
  const session = new Session(host, config);
  const tools = localTools(config);
  function update(ctx: ExtensionContext, branchChanged = false): void {
    context = ctx;
    if (manager !== ctx.sessionManager) {
      unsubscribe?.();
      manager = ctx.sessionManager as SessionManager;
      const store = manager;
      const append = store.appendModelChange.bind(store);
      // OMP journals model selection after updating its live model.
      const record: typeof append = (...args) => {
        const result = append(...args);
        session.update();
        return result;
      };
      store.appendModelChange = record;
      const renamed = store.onSessionNameChanged(() => session.update());
      unsubscribe = () => {
        renamed();
        if (store.appendModelChange === record) store.appendModelChange = append;
      };
    }
    session.update(branchChanged);
  }
  omp.on("session_start", (_event, ctx) => update(ctx));
  omp.on("session_switch", (_event, ctx) => update(ctx));
  omp.on("session_branch", (_event, ctx) => update(ctx));
  omp.on("session_tree", (_event, ctx) => {
    update(ctx, true);
    session.resetInputs();
  });
  omp.on("context", () => (host.active() ? { messages: [] } : undefined));
  omp.on("message_start", ({ message }, ctx) => {
    context = ctx;
    if (message.role === "user" && message.attribution !== "agent" && hasContent(message.content))
      session.touch();
  });
  omp.on("turn_end", (event, ctx) => {
    context = ctx;
    if (!host.active()) return;
    session.complete(
      event.message,
      event.toolResults.map((result) => ({
        ...result,
        content: content(result.content),
      })),
    );
  });
  omp.on("agent_end", async (_event, ctx) => {
    context = ctx;
    await session.settled();
  });
  omp.on("session_shutdown", () => {
    unsubscribe?.();
    session.close();
  });
  for (const tool of tools) {
    omp.registerTool({
      name: tool.name,
      label: tool.name,
      description: tool.description,
      parameters: z.toJSONSchema(tool.parameters),
      renderCall(args, { expanded, isPartial }) {
        if (isPartial || tool.name === "transfer") return invocation(tool.name, args, expanded);
      },
      renderResult(result, { expanded, isPartial }, _theme, args) {
        const rows = resultRows(tool.name, args, result.content, result.details, expanded);
        const nodes = rows.flatMap((row) => {
          const indent = "  ".repeat(row.depth ?? 0);
          const title = row.title
            ? [
                jsx("text", {
                  spans: [
                    {
                      t: indent + (row.isError ? "✗ " : "✓ "),
                      s: row.isError ? "error" : "success",
                    },
                    { t: row.title },
                    ...(row.summary ? [{ t: `  ${row.summary}`, s: "muted" }] : []),
                  ],
                  wrap: "none",
                }),
              ]
            : [];
          if (row.label)
            title.push(jsx("text", { spans: [{ t: indent + row.label, s: "accent" }] }));
          for (const { path, hunks } of row.files ?? []) title.push(jsx("diff", { path, hunks }));
          const text = row.content
            .flatMap((block) => (block.type === "text" ? [block.text] : []))
            .join("\n");
          return text
            ? [
                ...title,
                jsx("ansi", {
                  text: indent ? text.replace(/^/gm, indent) : text,
                  follow: !!row.shell || !!row.isError,
                  preview: expanded ? undefined : { lines: 5 },
                }),
              ]
            : title;
        });
        if (tool.name !== "transfer" && !isPartial)
          nodes.unshift(...invocation(tool.name, args, expanded, result.details));
        return nodes;
      },
      async execute(_id, args, signal, update, ctx) {
        const result = await tool.execute(session, args, signal, {
          // OMP exposes result details to scripts running under eval.
          display: Boolean(ctx.toolContext?.toolCall),
          update: (result) => update?.({ ...result, details: result.details }),
        });
        return { ...result, details: result.details };
      },
    });
  }
  const provider: ProviderConfig = {
    api: "chappie",
    baseUrl: config.connect ?? ipcEndpoint(getDirectory()),
    apiKey: "chappie",
    models: [
      {
        id: "remote",
        name: "Remote",
        reasoning: false,
        input: ["text", "image"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 1_000_000_000,
        maxTokens: 1_000_000_000,
      },
    ],
    streamSimple(model, context, options) {
      const stream = createAssistantMessageEventStream();
      // OMP snapshots the provider message before dispatching tools.
      const message = {
        ...createMessage<AssistantMessage["stopReason"]>(model, "stop"),
        responseId: randomUUID(),
      };
      const output = new ProviderOutput(message, stream, options?.signal);
      queueMicrotask(() => {
        void (
          options?.codexCompaction
            ? session.generate(output, { kind: "compaction", input: context })
            : session.start(
                output,
                (context.tools ?? []).map((tool) => ({
                  name: tool.name,
                  description: tool.description,
                  parameters: toolWireSchema(tool),
                })),
              )
        ).catch((error: unknown) => output.fail(error));
      });
      return stream;
    },
  };
  omp.registerProvider("chappie", provider);
}
