import type { TransferDetails } from "./files.ts";
import type { CallRange } from "./tools.ts";
import { displayPath, transferRows } from "./transfer.ts";

function fields(value: unknown): Record<string, unknown> {
	return value && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: {};
}

function workspace(session: Record<string, unknown>): string {
	if (!session.device) return "";
	return line(`@${session.device}${session.name ? `/${session.name}` : ""}`);
}

function list(value: unknown, format?: (item: string) => string): string {
	if (!Array.isArray(value)) return "";
	const items = value.filter((item) => typeof item === "string");
	return (format ? items.map(format) : items).join(", ");
}

function line(...parts: unknown[]): string {
	return parts
		.filter((part) => typeof part === "string" && part)
		.join(" ")
		.replace(/[\s\p{Cc}]+/gu, " ")
		.trim();
}

function callSummary(value: unknown): string {
	if (!Array.isArray(value)) return "";
	const calls = value.map(fields);
	const names = list(calls.map((call) => call.name));
	if (calls.length !== 1) return names;
	const args = Object.entries(fields(calls[0]?.arguments));
	const values = args.map(([key, arg]) => {
		const text = Array.isArray(arg)
			? "[…]"
			: arg !== null && typeof arg === "object"
				? "{…}"
				: String(arg);
		return args.length === 1 ? text : `${key}=${text}`;
	});
	return [names, ...values].join(" ");
}

export function toolSummary(name: string, value: unknown): string {
	const args = fields(value);
	switch (name) {
		case "remote_launch":
			return line(args.agent, args.mode && `(${args.mode})`, args.cwd);
		case "remote_tools":
			return line(list(args.names));
		case "remote_call":
			return line(callSummary(args.calls));
		case "remote_chat":
		case "remote_exit":
			return line(args.replyTo && "reply", args.text);
		case "transfer": {
			const paths = list(args.paths, displayPath);
			if (args.from)
				return line(list(fields(args.from).paths, displayPath), "→", paths);
			if (args.to) return line(paths, "→", list(fields(args.to).paths));
			return line(args.files && "Attachments →", paths);
		}
		default:
			return "";
	}
}

type Block = { type: string; text?: string };

export interface ResultRow<T extends Block> {
	title?: string;
	isError?: boolean;
	content: readonly (T | { type: "text"; text: string })[];
}

export function resultRows<T extends Block>(
	name: string,
	args: unknown,
	content: readonly T[],
	details: unknown,
	expanded: boolean,
	formatSize: (bytes: number) => string = (bytes) => `${bytes} B`,
): ResultRow<T>[] {
	const [head, ...rest] = content;
	if (name === "transfer") {
		const transfer = details as TransferDetails | undefined;
		if (!transfer?.device) return [{ content }];
		return [
			...transferRows(args, transfer, formatSize),
			...(rest.length ? [{ content: rest }] : []),
		];
	}
	if (head?.type !== "text" || !head.text) return [{ content }];
	let data: Record<string, unknown>;
	try {
		data = fields(JSON.parse(head.text));
	} catch {
		return [{ content }];
	}
	const rows: ResultRow<T>[] = [];
	const add = (text: string) =>
		rows.push({ content: [{ type: "text", text }] });
	switch (name) {
		case "remote_call": {
			const ranges = fields(details).calls as CallRange[] | undefined;
			const calls = fields(args).calls;
			if (!Array.isArray(ranges) || !Array.isArray(calls)) return [{ content }];
			let end = 1;
			for (const [index, range] of ranges.entries()) {
				if (range.end <= end || range.end > content.length)
					return [{ content }];
				const blocks = content.slice(end + 1, range.end);
				rows.push({
					title: line(callSummary([calls[index]])),
					isError: range.isError,
					// Each image is followed by its full resource URI in the model's content.
					content: expanded
						? blocks
						: blocks.filter((_block, i) => blocks[i - 1]?.type !== "image"),
				});
				end = range.end;
			}
			if (typeof data.cancelled === "string")
				rows.push({ title: data.cancelled, isError: true, content: [] });
			if (end < content.length) rows.push({ content: content.slice(end) });
			return rows;
		}
		case "remote_sessions": {
			if (!Array.isArray(data.sessions) || !Array.isArray(data.devices))
				return [{ content }];
			const devices = Map.groupBy(data.devices.map(fields), (d) => d.name);
			const sessions = Map.groupBy(data.sessions.map(fields), (s) => s.device);
			if (!expanded) {
				const count = (n: number, label: string) =>
					`${n} ${label}${n === 1 ? "" : "s"}`;
				add(
					`${count(data.devices.length, "device")}, ${count(data.sessions.length, "workspace")}`,
				);
			}
			for (const name of new Set([...devices.keys(), ...sessions.keys()])) {
				add(line(name));
				if (expanded)
					for (const device of devices.get(name) ?? [])
						add(`  ${line(device.platform, device.id)}`);
				for (const session of sessions.get(name) ?? []) {
					const activity = fields(session.activity);
					const status = line(
						activity.type,
						list(activity.tools ?? activity.kinds),
					);
					const label = line(session.agent, session.name);
					add(
						`  ${label}  ${line(session.cwd)}${status ? `  (${status})` : ""}`,
					);
					if (expanded) add(`    ${line(session.id, session.model)}`);
				}
			}
			if (expanded) add(`self: ${data.self}`);
			break;
		}
		case "remote_tools": {
			if (!Array.isArray(data.tools)) return [{ content }];
			const tools = data.tools.map(fields);
			const session = fields(data.session);
			if (expanded) {
				add(
					line(session.agent, session.cwd, session.model, workspace(session)),
				);
				if (!tools.length) add("No tools");
				for (const { name, description, parameters, ...extra } of tools) {
					add(
						`${name}\n${description}\n${JSON.stringify(parameters, null, 2)}`,
					);
					if (Object.keys(extra).length) add(JSON.stringify(extra, null, 2));
				}
				if (Array.isArray(data.skills) && data.skills.length)
					add(JSON.stringify(data.skills, null, 2));
			} else if (tools.length && Array.isArray(fields(args).names)) {
				if (session.device) add(workspace(session));
				for (const tool of tools)
					add(line(tool.name, String(tool.description).split("\n", 1)[0]));
			} else {
				add(
					line(
						list(tools.map((tool) => tool.name)) || "No tools",
						workspace(session),
					),
				);
			}
			const path = fields(data.globalAgents).path;
			if (typeof path === "string") add(path);
			break;
		}
		case "remote_launch": {
			const session = fields(data.session);
			if (typeof session.id !== "string") return [{ content }];
			const input = fields(args);
			add(
				line(
					input.agent !== session.agent && session.agent,
					input.cwd !== session.cwd && session.cwd,
					workspace(session),
				),
			);
			if (expanded) add(line(session.id, session.model));
			break;
		}
		case "remote_chat":
		case "remote_exit":
			if (typeof data.sessionId !== "string") return [{ content }];
			if (typeof data.cancelled === "string") add(data.cancelled);
			break;
		default:
			return [{ content }];
	}
	if (rest.length) rows.push({ content: rest });
	return rows;
}
