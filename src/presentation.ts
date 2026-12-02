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
