import type { CallRange } from "./tools.ts";

function fields(value: unknown): Record<string, unknown> {
	return value && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: {};
}

function shortId(value: unknown): string {
	if (typeof value !== "string") return "";
	return value.length > 8 ? `…${value.slice(-8)}` : value;
}

function list(value: unknown): string {
	return Array.isArray(value)
		? value.filter((item) => typeof item === "string").join(", ")
		: "";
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
	const session = shortId(args.sessionId);
	const target = session ? `→ ${session}` : "";
	switch (name) {
		case "remote_launch":
			return line(
				args.agent,
				args.mode && `(${args.mode})`,
				args.cwd,
				args.device && `→ ${shortId(args.device)}`,
			);
		case "remote_tools":
			return line(target, list(args.names));
		case "remote_call":
			return line(target, callSummary(args.calls));
		case "remote_chat":
		case "remote_exit":
			return line(
				target,
				args.replyTo && `reply ${shortId(args.replyTo)}`,
				args.text,
			);
		case "transfer": {
			const paths = list(args.paths);
			if (args.from) {
				const from = fields(args.from);
				return line(shortId(from.sessionId), list(from.paths), "→", paths);
			}
			if (args.to) {
				const to = fields(args.to);
				return line(paths, "→", shortId(to.sessionId), list(to.paths));
			}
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
): ResultRow<T>[] {
	const [head, ...rest] = content;
	if (name === "transfer") {
		const transfer = fields(details);
		const items = [transfer.resources, transfer.files].flatMap((items) =>
			Array.isArray(items) ? items.map(fields) : [],
		);
		if (items.length)
			return [
				...items.map((item) => ({
					content: [
						{
							type: "text" as const,
							text: line(
								item.path ?? item.name,
								item.error ?? `${item.bytes ?? item.size} B`,
							),
						},
					],
					isError: typeof item.error === "string",
				})),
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
			if (expanded)
				for (const device of data.devices.map(fields))
					add(line(device.name, device.platform, device.id));
			else
				add(
					`${data.devices.length} devices, ${data.sessions.length} workspaces`,
				);
			for (const session of data.sessions.map(fields)) {
				const activity = fields(session.activity);
				add(
					line(
						session.agent,
						session.name,
						session.device,
						session.cwd,
						expanded ? session.id : shortId(session.id),
						activity.type,
						list(activity.tools ?? activity.kinds),
					),
				);
			}
			if (expanded) add(`self: ${data.self}`);
			break;
		}
		case "remote_tools": {
			if (!Array.isArray(data.tools)) return [{ content }];
			if (expanded) add(JSON.stringify(data, null, 2));
			else {
				add(list(data.tools.map((tool) => fields(tool).name)) || "No tools");
				const path = fields(data.globalAgents).path;
				if (typeof path === "string") add(path);
			}
			break;
		}
		case "remote_launch": {
			const session = fields(data.session);
			if (typeof session.id !== "string") return [{ content }];
			add(line(session.agent, session.device, session.cwd, session.id));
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
