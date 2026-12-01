import * as z from "zod";
import type { CallResult, ChatResult } from "./broker.ts";
import { deliveryContent } from "./delivery.ts";
import { transferDescription, transferInput } from "./files.ts";
import type { Content } from "./host.ts";
import type { SessionInput } from "./ipc.ts";
import { launchDescription, launchInput } from "./launch.ts";
import { resourceDescriptors } from "./resources.ts";
import type { Session } from "./session.ts";
import {
	callsInput,
	chatInput,
	exitInput,
	inputContent,
	toolResult,
} from "./tools.ts";

export interface NativeResult {
	content: Content[];
	details?: unknown;
}

export interface NativeTool {
	name: string;
	description: string;
	parameters: z.ZodObject;
	execute(
		args: unknown,
		signal?: AbortSignal,
		update?: (result: NativeResult) => void,
	): Promise<NativeResult>;
}

export const definitions = [
	tool(
		"remote_sessions",
		"List connected devices and the user's agent workspaces reachable through Chappie, and identify this local session.",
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
		"Read native tool definitions from a Chappie session. Follow the instructions at globalAgents.path when provided.",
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
		"Execute one native tool batch in a Chappie session using definitions from remote_tools.",
		z.object({
			sessionId: z.string().min(1),
			calls: callsInput,
		}),
		async (session, { sessionId, calls }, signal) =>
			remoteResult(session, await session.call(sessionId, calls, signal)),
	),
	tool(
		"remote_chat",
		"Explain progress in the remote session while work continues, or answer a model request using replyTo.",
		chatInput.extend({ sessionId: z.string().min(1) }),
		async (session, { sessionId, text, replyTo }, signal) =>
			remoteResult(
				session,
				await session.message(
					sessionId,
					{ type: "chat", text, ...(replyTo ? { replyTo } : {}) },
					signal,
				),
			),
	),
	tool(
		"remote_exit",
		"Send your final assistant message and finish the remote turn.",
		exitInput.extend({ sessionId: z.string().min(1) }),
		async (session, { sessionId, text }, signal) =>
			remoteResult(
				session,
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

export function localTools(session: Session): NativeTool[] {
	return definitions
		.filter((tool) => session.localTools || tool.name === "transfer")
		.map((tool) => ({
			...tool,
			execute(
				args: unknown,
				signal?: AbortSignal,
				update?: (result: NativeResult) => void,
			) {
				return tool.execute(session, args, signal, update);
			},
		}));
}

export function localDeliveries(session: Session): Content[] {
	return nativeContent(deliveryContent(session.deliveries()));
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
				content: [...result.content, ...localDeliveries(session)],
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
	session: Session,
	result: ChatResult | CallResult,
): NativeResult {
	const output = toolResult(result, "remote_chat");
	const content = nativeContent(output.content);
	if (output.isError)
		throw new Error(
			[...content, ...localDeliveries(session)]
				.flatMap((block) => (block.type === "text" ? [block.text] : []))
				.join("\n"),
		);
	return {
		content,
		...("toolResults" in result
			? {
					details: {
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
