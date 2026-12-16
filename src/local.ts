import * as z from "zod";
import type { CallResult, ChatResult } from "./broker.ts";
import type { Config } from "./config.ts";
import { deliveryContent } from "./delivery.ts";
import { transferDescription, transferInput } from "./files.ts";
import type { Content } from "./host.ts";
import type { SessionInput } from "./ipc.ts";
import { launchDescription, launchInput } from "./launch.ts";
import { type CallRange, callPreview } from "./preview.ts";
import { resourceDescriptors } from "./resources.ts";
import type { Session } from "./session.ts";
import {
	callsInput,
	chatInput,
	exitInput,
	inputContent,
	type ToolInput,
	toolResult,
} from "./tools.ts";

export interface NativeResult {
	content: Content[];
	details?: unknown;
	isError?: boolean;
}

const definitions = [
	tool(
		"remote_sessions",
		"List connected devices and sessions using Chappie's Remote model. `self` is the caller's ID. Use the workspace the user specifies or the one established for this task. A matching directory alone isn't enough, especially in `~`, where sessions often span projects. Ask which conversation to resume if unclear, or propose a new workspace if none fits. If the user asks about an unlisted conversation, you can read its saved history from the chosen workspace on that device.",
		z.object({}),
		async (session, _args, signal) =>
			textResult(await session.sessions(signal)),
	),
	tool(
		"remote_launch",
		launchDescription,
		launchInput,
		async (session, args, signal) =>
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
			const { inputs, ...result } = await session.tools(
				sessionId,
				names,
				signal,
			);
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
		async (session, { sessionId, calls }, signal) =>
			remoteResult(await session.call(sessionId, calls, signal), calls),
	),
	tool(
		"remote_chat",
		"Share progress in the remote session, or use `replyTo` to answer a model request.",
		chatInput.extend({ sessionId: z.string().min(1) }),
		async (session, { sessionId, text, replyTo }, signal) =>
			remoteResult(
				await session.message(
					sessionId,
					{ type: "chat", text, ...(replyTo ? { replyTo } : {}) },
					signal,
				),
			),
	),
	tool(
		"remote_exit",
		"Send your final reply and end the remote turn.",
		exitInput.extend({ sessionId: z.string().min(1) }),
		async (session, { sessionId, text }, signal) =>
			remoteResult(
				await session.message(sessionId, { type: "exit", text }, signal),
			),
	),
	tool(
		"transfer",
		transferDescription,
		transferInput,
		(session, args, signal, update) =>
			session.transfer(args, signal, (details) =>
				update?.({ content: [], details }),
			),
	),
];

export type NativeTool = (typeof definitions)[number];

export function localTools(config: Pick<Config, "localTools">) {
	return config.localTools
		? definitions
		: definitions.filter((tool) => tool.name === "transfer");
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
		update?: (result: NativeResult) => void,
	) => Promise<NativeResult>,
) {
	return {
		name,
		description,
		parameters,
		execute: async (
			session: Session,
			args: unknown,
			signal?: AbortSignal,
			update?: (result: NativeResult) => void,
		) => {
			const result = await execute(
				session,
				parameters.parse(args),
				signal,
				update,
			);
			return {
				...result,
				content: [
					...result.content,
					...nativeContent(deliveryContent(session.deliveries())),
				],
			};
		},
	};
}

function textResult(value: unknown, inputs: SessionInput[] = []): NativeResult {
	return {
		content: [
			{ type: "text", text: JSON.stringify(value) },
			...inputContent(inputs, "remote_chat"),
		],
	};
}

function remoteResult(
	result: ChatResult | CallResult,
	calls?: ToolInput[],
): NativeResult {
	const ranges: CallRange[] = [];
	const output = toolResult(result, "remote_chat", (child, end) => {
		const call = calls?.[ranges.length];
		const view = call && callPreview(call, child, result.cwd);
		ranges.push({ end, isError: child.isError, ...(view && { view }) });
	});
	return {
		content: nativeContent(output.content),
		...(output.isError ? { isError: true } : {}),
		...("toolResults" in result
			? {
					details: {
						calls: ranges,
						resources: result.toolResults.flatMap((result) =>
							resourceDescriptors(result.details),
						),
					},
				}
			: {}),
	};
}

function nativeContent(
	content: ReturnType<typeof toolResult>["content"],
): Content[] {
	return content.map((block) =>
		block.type === "resource_link"
			? { type: "text", text: JSON.stringify({ resource: block }) }
			: block,
	);
}
