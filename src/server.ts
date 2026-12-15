import { readFileSync } from "node:fs";
import {
	McpServer,
	ResourceTemplate,
	type ServerContext,
} from "@modelcontextprotocol/server";
import * as z from "zod";
import packageJson from "../package.json" with { type: "json" };
import { type Source, source } from "./activity.ts";
import type { Broker } from "./broker.ts";
import { deliveryContent } from "./delivery.ts";
import { transferDescription, transferInput } from "./files.ts";
import { launchDescription, launchInput } from "./launch.ts";
import {
	callInput,
	callsInput,
	chatInput,
	exitInput,
	inputContent,
	parseCalls,
	toolResult,
} from "./tools.ts";

const instructions = readFileSync(
	new URL("./instructions.md", import.meta.url),
	"utf8",
).trim();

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

export function createServer(broker: Broker): McpServer {
	const server = new McpServer(
		{
			name: "chappie",
			version: packageJson.version,
		},
		{ instructions },
	);

	function handle<Args, Result>(
		callback: (args: Args, context: RequestContext) => Promise<Result>,
	) {
		return (
			args: Args,
			{ mcpReq: { _meta, signal } }: ServerContext,
		): Promise<Result> => {
			signal.throwIfAborted();
			const chatId = _meta?.["openai/session"];
			const origin =
				typeof chatId === "string" && chatId
					? source(chatId, _meta?.["otunnel/requestId"], "ChatGPT")
					: { label: "MCP" };
			return callback(args, { origin, signal });
		};
	}

	const sessionId = z
		.string()
		.min(1)
		.optional()
		.describe(
			"Target workspace ID; omit only when this conversation has a default",
		);

	server.registerTool(
		"init",
		{
			title: "Session environment",
			description:
				"Read the workspace environment and tool catalog. In ChatGPT, select it as this conversation's default.",
			outputSchema,
			inputSchema: z.object({ sessionId }),
			annotations: toolAnnotations,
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
			title: "Send a progress update",
			description:
				"Explain progress in the session while work continues, or answer a model request using replyTo.",
			outputSchema,
			inputSchema: chatInput.extend({ sessionId }),
			annotations: toolAnnotations,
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
			title: "Finish the remote turn",
			description:
				"Send the final assistant message and finish the turn. Clears the default if it points to this session.",
			outputSchema,
			inputSchema: exitInput.extend({ sessionId }),
			annotations: toolAnnotations,
		},
		handle(async ({ text, sessionId }, context) => {
			const result = await broker.exit(
				context.origin,
				text,
				context.signal,
				sessionId,
			);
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
			title: "Native tools",
			description: "Read full native tool definitions for use with call.",
			outputSchema,
			inputSchema: z.object({
				names: z
					.array(z.string())
					.min(1)
					.optional()
					.describe("Tool names to describe; omit to return every active tool"),
				sessionId,
			}),
			annotations: toolAnnotations,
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
			title: "Run native tools",
			description:
				"Run one native tool batch using the definitions returned by tools.",
			outputSchema,
			inputSchema: callInput.safeExtend({ sessionId }),
			annotations: toolAnnotations,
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
			title: "Transfer files",
			description: `${transferDescription} Omit files, from, and to to return file links.`,
			outputSchema,
			inputSchema: transferInput.extend({ sessionId }),
			annotations: toolAnnotations,
			_meta: { "openai/fileParams": ["files"] },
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
			title: "Session history",
			description: "Read a session's native conversation records.",
			outputSchema,
			inputSchema: z.object({ sessionId }),
			annotations: toolAnnotations,
		},
		handle(async (args, context) => {
			const { history, ...session } = await broker.history(
				context.origin.clientId,
				args.sessionId,
				context.signal,
			);
			return formatResult({
				content: [
					...textResult(session).content,
					{ type: "text", text: history },
				],
			});
		}),
	);

	server.registerTool(
		"launch",
		{
			title: "Launch session",
			description: launchDescription,
			outputSchema,
			inputSchema: launchInput,
			annotations: toolAnnotations,
		},
		handle(async (args, context) =>
			finishResult(
				broker,
				context,
				textResult(await broker.launch(args, context.signal)),
			),
		),
	);

	server.registerTool(
		"sessions",
		{
			title: "Sessions",
			description:
				"List connected devices and the user's agent workspaces reachable through Chappie, including this conversation's default session ID.",
			outputSchema,
			inputSchema: z.object({}),
			annotations: toolAnnotations,
		},
		handle(async (_args, context) => {
			const chatId = context.origin.clientId;
			const inputs = await broker.inputs(chatId, context.signal);
			const result = textResult(
				{
					defaultSessionId: broker.binding(chatId) ?? null,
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
			const resource = await broker.readResource(
				uri.href,
				context.mcpReq.signal,
			);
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

function textResult(
	value: unknown,
	inputs: Parameters<typeof inputContent>[0] = [],
) {
	return {
		content: [
			{ type: "text" as const, text: JSON.stringify(value) },
			...inputContent(inputs),
		],
	};
}

async function finishResult<
	T extends { content: ReturnType<typeof toolResult>["content"] },
>(broker: Broker, context: RequestContext, result: T) {
	context.signal.throwIfAborted();
	const chatId = context.origin.clientId;
	if (!chatId) return formatResult(result);
	const deliveries = broker.deliveries(chatId);
	const content = [...result.content, ...deliveryContent(deliveries)];
	await broker.acknowledge(deliveries, context.signal);
	return formatResult({ ...result, content });
}

function formatResult<
	T extends { content: ReturnType<typeof toolResult>["content"] },
>(result: T) {
	return {
		...result,
		structuredContent: {
			text: result.content
				.flatMap((block) => (block.type === "text" ? [block.text] : []))
				.join("\n"),
		},
	};
}
