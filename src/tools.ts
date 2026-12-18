import * as z from "zod";

import { toolResultContent } from "./delivery.ts";
import type { ToolResultMessage } from "./host.ts";
import type { CallResult, ChatResult, SessionInput } from "./ipc.ts";
import { contentWithImageReferences } from "./resources.ts";

// JSON Schema's empty schema already admits every JSON value.
const json = z.json();
const argument = z
  .unknown()
  .refine(
    (value): value is z.infer<typeof json> => json.safeParse(value).success,
    "Expected a JSON value",
  );

export const callsInput = z
  .array(
    z.object({
      name: z.string().min(1),
      arguments: z.record(z.string(), argument),
    }),
  )
  .min(1);

export type ToolInput = z.infer<typeof callsInput>[number];

export const callInput = z
  .object({
    calls: callsInput.optional(),
    base64: z
      .string()
      .optional()
      .describe(
        "The `calls` array encoded as UTF-8 JSON and then Base64. Supply either `calls` or `base64`.",
      ),
  })
  .refine(
    (input) => (input.calls !== undefined) !== (input.base64 !== undefined),
    "Supply either calls or base64",
  );

export const chatInput = z.object({
  text: z.string().min(1).describe("Assistant message or requested model output"),
  replyTo: z.string().optional().describe("Model request ID to answer"),
});

export const exitInput = z.object({
  text: z.string().regex(/\S/, "Provide a final message").describe("Final assistant message"),
});

export function parseCalls(input: z.infer<typeof callInput>): ToolInput[] {
  if (input.calls) return input.calls;
  const bytes = Buffer.from(atob(input.base64 ?? ""), "latin1");
  return callsInput.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)));
}

export function batchResult(
  result: ChatResult | CallResult,
  onResult?: (child: ToolResultMessage, end: number) => void,
) {
  const {
    session: { id: sessionId, cwd },
    cancelled,
  } = result;
  const toolResults = "toolResults" in result ? result.toolResults : [];
  const content: ReturnType<typeof toolResultContent> = [
    {
      type: "text" as const,
      text: JSON.stringify({
        sessionId,
        cwd,
        ...(cancelled ? { cancelled } : {}),
      }),
    },
  ];
  for (const child of toolResults) {
    for (const block of toolResultContent(child, sessionId)) content.push(block);
    onResult?.(child, content.length);
  }
  return {
    content,
    isError: Boolean(cancelled) || toolResults.some((result) => result.isError),
  };
}

export function inputGroups(inputs: SessionInput[], replyTool: "chat" | "remote_chat" = "chat") {
  const callTool = replyTool === "chat" ? "call" : "remote_call";
  return inputs.map((input) => {
    const { id, sessionId } = input;
    if ("request" in input) {
      const task =
        input.request.kind === "compaction"
          ? "Summarize the conversation as requested in the input below."
          : "Write the response requested in the input below.";
      return [
        {
          type: "text" as const,
          text: JSON.stringify({
            request: id,
            sessionId,
            kind: input.request.kind,
            instructions: `${task} Reply with \`${replyTool}\` using this \`sessionId\` and the \`request\` ID as \`replyTo\`. You can use \`${callTool}\` in this session once you've answered all pending requests.`,
          }),
        },
        { type: "text" as const, text: JSON.stringify(input.request.input) },
      ];
    }
    return [
      { type: "text" as const, text: JSON.stringify({ input: id, sessionId }) },
      ...(typeof input.message.content === "string"
        ? [{ type: "text" as const, text: input.message.content }]
        : contentWithImageReferences(sessionId, input.message.content)),
    ];
  });
}
