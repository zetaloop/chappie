import * as z from "zod";

import type { Config } from "./config.ts";
import { deliveryGroups } from "./delivery.ts";
import { transferDescription, transferInput } from "./files.ts";
import type { Content } from "./host.ts";
import type { CallResult, ChatResult, SessionInput } from "./ipc.ts";
import { launchDescription, launchInput, sessionsInput } from "./launch.ts";
import { type CallRange, callPreview } from "./preview.ts";
import { resourceDescriptors } from "./resources.ts";
import type { Session } from "./session.ts";
import {
  batchResult,
  callsInput,
  chatInput,
  exitInput,
  inputGroups,
  type ToolInput,
} from "./tools.ts";

export interface NativeResult {
  content: Content[];
  details?: object;
  isError?: boolean;
}

interface ToolOptions {
  display?: boolean | ((metadata: object) => void);
  update?: (result: NativeResult) => void;
}

const definitions = [
  tool(
    "remote_sessions",
    "List connected devices and sessions using Chappie's Remote model. `self` is the caller's ID. Use the workspace the user specifies or the one established for this task. A matching directory alone isn't enough, especially in `~`, where sessions often span projects. Ask which conversation to resume if unclear, or propose a new workspace if none fits. If the user asks about an unlisted conversation, you can read its saved history from the chosen workspace on that device.",
    sessionsInput,
    async (session, args, signal) => textResult(await session.sessions(args, signal)),
  ),
  tool("remote_launch", launchDescription, launchInput, async (session, args, signal) =>
    textResult(await session.launch(args, signal)),
  ),
  tool(
    "remote_tools",
    "Get tool definitions from the chosen workspace. This can start a turn. Follow the instructions at `globalAgents.path` if provided.",
    z.object({
      sessionId: z.string().min(1),
      names: z.array(z.string()).min(1).optional(),
    }),
    async (session, { sessionId, names }, signal) => {
      const { inputs, ...result } = await session.tools(sessionId, names, signal);
      return textResult(result, inputs);
    },
  ),
  tool(
    "remote_call",
    "Run one or more tools in the target session using the definitions from `remote_tools`.",
    z.object({
      sessionId: z.string().min(1),
      calls: callsInput,
    }),
    async (session, { sessionId, calls }, signal, options) =>
      remoteResult(await session.call(sessionId, calls, signal), options, calls),
  ),
  tool(
    "remote_chat",
    "Share progress in the remote session, or use `replyTo` to answer a model request.",
    chatInput.extend({ sessionId: z.string().min(1) }),
    async (session, { sessionId, text, replyTo }, signal, options) =>
      remoteResult(
        await session.message(
          sessionId,
          { type: "chat", text, ...(replyTo ? { replyTo } : {}) },
          signal,
        ),
        options,
      ),
  ),
  tool(
    "remote_exit",
    "Send your final reply and end the remote turn.",
    exitInput.extend({ sessionId: z.string().min(1) }),
    async (session, { sessionId, text }, signal, options) =>
      remoteResult(await session.message(sessionId, { type: "exit", text }, signal), options),
  ),
  tool("transfer", transferDescription, transferInput, (session, args, signal, options) =>
    session.transfer(args, signal, (details) => options?.update?.({ content: [], details })),
  ),
];

export type NativeTool = (typeof definitions)[number];

export function localTools(config: Pick<Config, "localTools">) {
  return config.localTools ? definitions : definitions.filter((tool) => tool.name === "transfer");
}

export function mcpTool({ name, description, parameters }: NativeTool) {
  return {
    description,
    inputSchema: parameters,
    ...(name === "remote_sessions" || name === "remote_tools"
      ? { annotations: { readOnlyHint: true } }
      : {}),
  };
}

function tool<S extends z.ZodObject>(
  name: string,
  description: string,
  parameters: S,
  execute: (
    session: Session,
    args: z.output<S>,
    signal?: AbortSignal,
    options?: ToolOptions,
  ) => Promise<NativeResult & { inputs?: SessionInput[]; view?: object }>,
) {
  return {
    name,
    description,
    parameters,
    execute: async (
      session: Session,
      args: unknown,
      signal?: AbortSignal,
      options: ToolOptions = {
        display: name === "remote_call" && session.executing,
      },
    ) => {
      const {
        inputs = [],
        view,
        ...result
      } = await execute(session, parameters.parse(args), signal, options);
      const groups = [
        ...inputGroups(inputs, "remote_chat"),
        ...deliveryGroups(session.deliveries()),
      ];
      for (const blocks of groups) result.content.push(...nativeContent(blocks));
      const display = options.display;
      if (display && (view || groups.length)) {
        const meta = {
          ...result.details,
          ...view,
          ...(groups.length && {
            updates: groups.map((blocks) => blocks.length),
          }),
        };
        if (display === true) result.details = meta;
        else display(meta);
      }
      return result;
    },
  };
}

function textResult(value: unknown, inputs: SessionInput[] = []) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(value) }],
    inputs,
  };
}

function remoteResult(
  result: ChatResult | CallResult,
  { display }: ToolOptions = {},
  calls?: ToolInput[],
) {
  const { device, name, cwd } = result.session;
  const ranges: CallRange[] = [];
  const output = batchResult(result, (child, end) => {
    const call = display && calls?.[ranges.length];
    const view = call && callPreview(call, child, cwd);
    ranges.push({ end, isError: child.isError, ...(view && { view }) });
  });
  const details =
    "toolResults" in result
      ? {
          calls:
            typeof display === "function"
              ? ranges.map(({ end, isError }) => ({ end, isError }))
              : ranges,
          resources: result.toolResults.flatMap((child) => resourceDescriptors(child.details)),
        }
      : undefined;
  return {
    content: nativeContent(output.content),
    inputs: result.inputs,
    ...(output.isError ? { isError: true } : {}),
    ...(details && { details }),
    ...(display && {
      view: {
        device,
        ...(name && { name }),
        ...(details && { calls: ranges }),
      },
    }),
  };
}

function nativeContent(content: ReturnType<typeof batchResult>["content"]): Content[] {
  return content.map((block) =>
    block.type === "resource_link"
      ? { type: "text", text: JSON.stringify({ resource: block }) }
      : block,
  );
}
