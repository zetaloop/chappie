import {
	callNotes,
	callSubject,
	compactSummary,
	nativeDetails,
	shellDisplay,
	toolOrigin,
} from "@zetaloop/born-native/display";
import type { ToolResultMessage } from "./host.ts";
import type { ToolInput } from "./tools.ts";

export interface CallRange {
	end: number;
	isError: boolean;
	view?: CallPreview;
}

export interface CallPreview {
	subject?: string;
	argument?: string;
	summary?: string;
	shell?: { start: number; end: number };
}

export function callPreview(
	call: ToolInput,
	result: ToolResultMessage,
	cwd: string,
): CallPreview | undefined {
	const origin = toolOrigin(result.details);
	if (!origin) return;
	const { nativeName, category, source } = origin;
	const args = call.arguments;
	const data = nativeDetails(result);
	const view: CallPreview = {};
	const subject = callSubject(nativeName, args, cwd);
	if (subject) {
		const key = Object.keys(args).find((key) => args[key] === subject);
		if (key) view.argument = key;
		else view.subject = subject;
	}
	if (category === "shell") {
		const first = result.content[0];
		const raw = first?.type === "text" ? first.text : "";
		const shell = shellDisplay(nativeName, raw, data, cwd);
		const start = shell.outputPrefix?.length ?? 0;
		view.shell = { start, end: start + shell.output.length };
		const notes = callNotes(args, cwd, source);
		if (shell.note && (shell.exitCode !== 0 || shell.sessionId || shell.jobId))
			notes.push(shell.note);
		if (notes.length) view.summary = notes.join(", ");
	} else if (!result.isError) {
		const summary = compactSummary(nativeName, data, args);
		if (summary) view.summary = summary;
	}
	return view;
}
