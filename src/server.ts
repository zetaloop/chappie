import { readFileSync } from "node:fs";

import { McpServer, ResourceTemplate, type ServerContext } from "@modelcontextprotocol/server";
import * as z from "zod";

import packageJson from "../package.json" with { type: "json" };
import { type Source, source } from "./activity.ts";
import type { Broker } from "./broker.ts";
import { deliveryGroups } from "./delivery.ts";
import { transferDescription, transferInput } from "./files.ts";
import { launchDescription, launchInput } from "./launch.ts";
import {
  batchResult,
  callInput,
  callsInput,
  chatInput,
  exitInput,
  inputGroups,
  parseCalls,
} from "./tools.ts";

const instructions = readFileSync(new URL("./instructions.md", import.meta.url), "utf8").trim();

const outputSchema = z.object({
  text: z
    .string()
    .describe(
      "Tool output and session updates. Images and file resources accompany the text as content blocks.",
    ),
});

// These hints reduce intermittent tool loss in ChatGPT developer mode.
const toolAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

interface RequestContext {
  origin: Source;
  signal: AbortSignal;
}

export function createServer(broker: Broker, transport: "stdio" | "http"): McpServer {
  const http = transport === "http";
  const server = new McpServer(
    {
      name: "chappie",
      version: packageJson.version,
    },
    { instructions },
  );

  function handle<Args, Result extends { content: ReturnType<typeof toolResult>["content"] }>(
    callback: (args: Args, context: RequestContext) => Promise<Result>,
  ) {
    return async (args: Args, { mcpReq: { _meta, signal } }: ServerContext) => {
      signal.throwIfAborted();
      const chatId = !http && _meta?.["openai/session"];
      const origin =
        typeof chatId === "string" && chatId
          ? source(chatId, _meta?.["otunnel/requestId"], "ChatGPT")
          : { label: "MCP" };
      const result = await callback(args, { origin, signal });
      return http ? result : formatResult(result);
    };
  }

  const tool = {
    annotations: toolAnnotations,
    ...(http ? {} : { outputSchema }),
  };
  const id = z.string().min(1);
  const sessionId = http
    ? id.describe("Target workspace ID")
    : id.optional().describe("Target workspace ID; omit only when this conversation has a default");

  server.registerTool(
    "init",
    {
      ...tool,
      title: "Session environment",
      description:
        "Read the selected workspace's environment and tool catalog. This can start a turn." +
        (http ? "" : " In ChatGPT, this also sets the default workspace for this conversation."),
      inputSchema: z.object({ sessionId }),
    },
    handle(async (args, context) => {
      const { inputs, ...initialized } = await broker.initialize(
        context.origin,
        args.sessionId,
        context.signal,
      );
      return finishResult(broker, context, textResult(initialized, inputs));
    }),
  );

  server.registerTool(
    "chat",
    {
      ...tool,
      title: "Send a message",
      description: "Share progress in the session, or use `replyTo` to answer a model request.",
      inputSchema: chatInput.extend({ sessionId }),
    },
    handle(async (args, context) => {
      const result = await broker.chat(
        context.origin,
        args.sessionId,
        args.text,
        context.signal,
        args.replyTo,
      );
      return finishResult(broker, context, toolResult(result));
    }),
  );

  server.registerTool(
    "exit",
    {
      ...tool,
      title: "Finish the remote turn",
      description:
        "Send your final reply and end the remote turn." +
        (http ? "" : " In ChatGPT, exiting the default session clears that selection."),
      inputSchema: exitInput.extend({ sessionId }),
    },
    handle(async ({ text, sessionId }, context) => {
      const result = await broker.exit(context.origin, text, context.signal, sessionId);
      return finishResult(
        broker,
        context,
        "notice" in result ? textResult(result) : toolResult(result),
      );
    }),
  );

  server.registerTool(
    "tools",
    {
      ...tool,
      title: "Native tools",
      description:
        "Get the selected workspace's native tool definitions for `call`. This can start a turn.",
      inputSchema: z.object({
        names: z
          .array(z.string())
          .min(1)
          .optional()
          .describe("Omit this list to get all active tools"),
        sessionId,
      }),
    },
    handle(async (args, context) => {
      const { inputs, ...inspected } = await broker.tools(
        context.origin.clientId,
        args.sessionId,
        args.names,
        context.signal,
      );
      return finishResult(
        broker,
        context,
        textResult(
          {
            session: inspected.session,
            tools: inspected.tools,
          },
          inputs,
        ),
      );
    }),
  );

  server.registerTool(
    "call",
    {
      ...tool,
      title: "Run native tools",
      description:
        "Run one or more tools in the selected session using the definitions from `tools`.",
      inputSchema: callInput.safeExtend({ sessionId }),
    },
    handle(async (args, context) => {
      const result = await broker.call(
        context.origin,
        args.sessionId,
        parseCalls(args),
        context.signal,
      );
      return finishResult(broker, context, toolResult(result));
    }),
  );

  server.registerTool(
    "transfer",
    {
      ...tool,
      title: "Transfer files",
      description: `${transferDescription} To get download links, supply just \`sessionId\` and \`paths\`.`,
      inputSchema: transferInput.extend({ sessionId }),
      ...(http ? {} : { _meta: { "openai/fileParams": ["files"] } }),
    },
    handle(async ({ sessionId, ...input }, context) => {
      const result = await broker.call(
        context.origin,
        sessionId,
        callsInput.parse([{ name: "transfer", arguments: input }]),
        context.signal,
      );
      return finishResult(broker, context, toolResult(result));
    }),
  );

  server.registerTool(
    "history",
    {
      ...tool,
      title: "Session history",
      description:
        "Read the conversation recorded by the agent in a workspace listed by `sessions`.",
      inputSchema: z.object({ sessionId }),
    },
    handle(async (args, context) => {
      const { history, ...session } = await broker.history(
        context.origin.clientId,
        args.sessionId,
        context.signal,
      );
      return {
        content: [...textResult(session).content, { type: "text", text: history }],
      };
    }),
  );

  server.registerTool(
    "launch",
    {
      ...tool,
      title: "Launch session",
      description: launchDescription,
      inputSchema: launchInput,
    },
    handle(async (args, context) =>
      finishResult(broker, context, textResult(await broker.launch(args, context.signal))),
    ),
  );

  server.registerTool(
    "sessions",
    {
      ...tool,
      title: "Sessions",
      description:
        "List connected devices and sessions using Chappie's Remote model. Use `history` to find the conversation to resume. If the task has no workspace, propose starting one.",
      inputSchema: z.object({}),
    },
    handle(async (_args, context) => {
      const chatId = context.origin.clientId;
      const inputs = await broker.inputs(chatId, context.signal);
      const result = textResult(
        {
          ...(chatId ? { defaultSessionId: broker.binding(chatId) ?? null } : {}),
          sessions: broker.listSessions(),
          devices: broker.listDevices(),
        },
        inputs,
      );
      return finishResult(broker, context, result);
    }),
  );

  server.registerResource(
    "Session resource",
    new ResourceTemplate("chappie://session/{sessionId}/{kind}/{id}/{name}", {
      list: undefined,
    }),
    { title: "Session resource" },
    async (uri, _variables, context) => {
      const resource = await broker.readResource(uri.href, context.mcpReq.signal);
      return {
        contents: [
          {
            uri: resource.uri,
            mimeType: resource.mimeType,
            blob: resource.blob,
          },
        ],
      };
    },
  );

  return server;
}

function toolResult(result: Parameters<typeof batchResult>[0]) {
  const output = batchResult(result);
  output.content.push(...inputGroups(result.inputs).flat());
  return output;
}

function textResult(value: unknown, inputs: Parameters<typeof inputGroups>[0] = []) {
  return {
    content: [
      { type: "text" as const, text: JSON.stringify(value) },
      ...inputGroups(inputs).flat(),
    ],
  };
}

async function finishResult<T extends { content: ReturnType<typeof toolResult>["content"] }>(
  broker: Broker,
  context: RequestContext,
  result: T,
) {
  context.signal.throwIfAborted();
  const chatId = context.origin.clientId;
  if (!chatId) return result;
  const deliveries = broker.deliveries(chatId);
  const content = [...result.content, ...deliveryGroups(deliveries).flat()];
  await broker.acknowledge(deliveries, context.signal);
  return { ...result, content };
}

function formatResult<T extends { content: ReturnType<typeof toolResult>["content"] }>(result: T) {
  return {
    ...result,
    structuredContent: {
      text: result.content
        .flatMap((block) => (block.type === "text" ? [block.text] : []))
        .join("\n"),
    },
  };
}
