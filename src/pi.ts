import { access } from "node:fs/promises";
import { hostname } from "node:os";
import { resolve } from "node:path";

import {
  type AssistantMessage,
  createAssistantMessageEventStream,
  getCurrentTools,
  type UserMessage,
} from "@earendil-works/pi-ai";
import {
  type ExtensionAPI,
  type ExtensionContext,
  getAgentDir,
  type SessionEntry,
  withFileMutationQueue,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import * as z from "zod";

import { type Activity, branchActivity, hasContent } from "./activity.ts";
import { readConfig } from "./config.ts";
import { historyText } from "./history.ts";
import type { Host } from "./host.ts";
import type { SessionInput } from "./ipc.ts";
import { localTools } from "./local.ts";
import { codemodeRenderer, renderCall, renderResult } from "./pi-render.ts";
import { createMessage, providerConfig, ProviderOutput } from "./provider.ts";
import { Session } from "./session.ts";

interface Notice extends Activity {
  message: string;
  type: "info" | "warning" | "error";
}

export default async function chappie(pi: ExtensionAPI): Promise<void> {
  const config = await readConfig();
  let context: ExtensionContext | undefined;
  let model: ExtensionContext["model"];
  let inputCursor: string | null = null;
  const requests = new WeakMap<AbortSignal, string>();

  const current = (): ExtensionContext => {
    if (!context) throw new Error("Session has not started");
    return context;
  };

  const host: Host = {
    describe() {
      const ctx = current();
      const name = pi.getSessionName();
      return {
        id: ctx.sessionManager.getSessionId(),
        agent: "pi",
        cwd: ctx.cwd,
        device: hostname(),
        ...(model ? { model: `${model.provider}/${model.id}` } : {}),
        ...(name ? { name } : {}),
      };
    },
    active: () => model?.provider === "chappie",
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
        skills: pi.getCommands().filter((command) => command.source === "skill"),
        ...(globalAgents ? { globalAgents } : {}),
      };
    },
    async history() {
      return historyText(current().sessionManager.getBranch());
    },
    inputs(): SessionInput[] {
      const manager = current().sessionManager;
      const leafId = manager.getLeafId();
      if (leafId === inputCursor) return [];
      const entries: SessionEntry[] = [];
      let entry = manager.getLeafEntry();
      while (entry && entry.id !== inputCursor) {
        entries.push(entry);
        entry = entry.parentId ? manager.getEntry(entry.parentId) : undefined;
      }
      const changedBranch = inputCursor !== null && !entry;
      inputCursor = leafId;
      if (changedBranch) {
        session.resetInputs();
        return [];
      }
      const inputs: SessionInput[] = [];
      for (const entry of entries.reverse()) {
        if (entry.type !== "message" || entry.message.role !== "user") continue;
        inputs.push({
          id: entry.id,
          sessionId: manager.getSessionId(),
          message: entry.message as UserMessage,
        });
      }
      return inputs;
    },
    resetInputs() {
      inputCursor = context?.sessionManager.getLeafId() ?? null;
    },
    wake() {
      pi.sendMessage(
        { customType: "chappie.request", content: "", display: false },
        { triggerTurn: true },
      );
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
      pi.appendEntry<Notice>("chappie.notice", { message, type, ...activity });
    },
    mutate: withFileMutationQueue,
  };

  const session = new Session(host, config);
  const tools = localTools(config);
  pi.registerToolRenderer(codemodeRenderer(tools));
  const update = (ctx: ExtensionContext, selected = ctx.model): void => {
    context = ctx;
    model = selected;
    session.update();
  };

  pi.registerEntryRenderer<Notice>("chappie.notice", ({ data }, _options, theme) => {
    if (!data) return;
    return new Text(theme.fg(data.type === "info" ? "dim" : data.type, data.message), 1, 0);
  });
  pi.on("session_start", (_event, ctx) => {
    update(ctx);
    // Pi stores precolored footer text; widget invalidation follows theme changes.
    ctx.ui.setWidget("chappie", () => ({
      render: () => [],
      invalidate: () => host.status?.(session.connectionStatus),
    }));
  });
  pi.on("model_select", (event, ctx) => update(ctx, event.model));
  pi.on("session_info_changed", (_event, ctx) => update(ctx));
  pi.on("session_tree", (event, ctx) => {
    context = ctx;
    if (host.active()) {
      session.resetInputs();
      inputCursor = event.newLeafId;
      session.update(true);
    }
  });
  pi.on("message_start", ({ message }) => {
    if (message.role === "user" && hasContent(message.content)) session.touch();
  });
  pi.on("session_before_compact", (event) => {
    requests.set(event.signal, "compaction");
  });
  pi.on("session_before_tree", (event) => {
    requests.set(event.signal, "summary");
  });
  pi.on("context", (event) => ({
    messages: host.active()
      ? []
      : event.messages.filter(
          (message) => message.role !== "custom" || message.customType !== "chappie.request",
        ),
  }));
  pi.on("turn_end", (event, ctx) => {
    context = ctx;
    session.complete(event.message, event.toolResults);
  });
  pi.on("agent_settled", async (_event, ctx) => {
    context = ctx;
    await session.settled();
  });
  pi.on("session_shutdown", () => session.close());
  for (const tool of tools) {
    pi.registerTool({
      name: tool.name,
      label: tool.name,
      description: tool.description,
      renderCall: renderCall(tool.name),
      renderResult: renderResult(tool.name),
      parameters: Type.Unsafe<Record<string, unknown>>(z.toJSONSchema(tool.parameters)),
      async execute(_id, args, signal, update) {
        const result = await tool.execute(session, args, signal, {
          display: true,
          update: (result) => update?.({ ...result, details: result.details }),
        });
        return { ...result, details: result.details };
      },
    });
  }
  pi.registerProvider("chappie", {
    ...providerConfig(config),
    name: "Chappie",
    streamSimple(model, input, options) {
      const stream = createAssistantMessageEventStream();
      const message = createMessage<AssistantMessage["stopReason"]>(model, "pending");
      const output = new ProviderOutput(message, stream, options?.signal);
      if (output.closed) return stream;
      const kind = options?.signal ? requests.get(options.signal) : undefined;
      if (kind) {
        void session
          .generate(output, { kind, input })
          .catch((error: unknown) => output.fail(error));
      } else {
        const registered = new Map(pi.getAllTools().map((tool) => [tool.name, tool]));
        const tools = getCurrentTools(input.messages).map((tool) => ({
          ...registered.get(tool.name),
          ...tool,
          parameters: { ...tool.parameters },
        }));
        void session.start(output, tools).catch((error: unknown) => output.fail(error));
      }
      return stream;
    },
  });
}
