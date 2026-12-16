import { hostname } from "node:os";
import { parseStreamingJson } from "@earendil-works/pi-ai";
import {
	formatSize,
	getMarkdownTheme,
	renderDiff,
	type Theme,
	type ToolRendererResolver,
	type ToolRenderers,
} from "@earendil-works/pi-coding-agent";
import {
	type Component,
	Container,
	Markdown,
	Text,
	TruncatedText,
	truncateToWidth,
} from "@earendil-works/pi-tui";
import type { NativeTool } from "./local.ts";
import { outgoingMessage, resultRows, toolSummary } from "./presentation.ts";
import type { FilePatch } from "./preview.ts";
import { transferTitle } from "./transfer.ts";

function fileDiff(file: FilePatch) {
	return file.hunks
		.map(({ oldStart, newStart, lines }) => {
			let before = oldStart;
			let after = newStart;
			return lines
				.map((line) => {
					if (line.startsWith("-")) return `-${before++} ${line.slice(1)}`;
					if (line.startsWith("+")) return `+${after++} ${line.slice(1)}`;
					if (!line.startsWith(" ")) return line;
					before++;
					return ` ${after++} ${line.slice(1)}`;
				})
				.join("\n");
		})
		.join("\n…\n");
}

function preview(body: Component, theme: Theme, tail = false): Component {
	return {
		render(width) {
			const lines = body.render(width);
			if (lines.length <= 5) return [...lines];
			const more = lines.length - 5;
			const hint = `… (${more} more ${more === 1 ? "line" : "lines"})`;
			const notice = theme.fg("muted", truncateToWidth(hint, width));
			return tail
				? [notice, ...lines.slice(-5)]
				: [...lines.slice(0, 5), notice];
		},
		invalidate: () => body.invalidate(),
	};
}

export function renderCall(
	name: string,
): NonNullable<ToolRenderers["renderCall"]> {
	return (args, theme, context) => {
		if (name === "transfer") {
			const header = new Text(
				theme.fg("toolTitle", theme.bold(transferTitle(args, hostname()))),
				0,
				0,
			);
			context.state.header = header;
			return header;
		}
		const title = theme.fg("toolTitle", theme.bold(name));
		if (name === "remote_call" && !context.expanded && !context.isPartial)
			return new Container();
		const message = outgoingMessage(name, args, context.expanded);
		if (message) {
			const view = new Container();
			view.addChild(
				new Text(
					title +
						(message.label ? theme.fg("muted", `  ${message.label}`) : ""),
					0,
					0,
				),
			);
			const body = new Markdown(message.text, 0, 0, getMarkdownTheme());
			view.addChild(context.expanded ? body : preview(body, theme));
			return view;
		}
		if (context.expanded && args && Object.keys(args).length) {
			return new Text(
				`${title}\n${theme.fg("muted", JSON.stringify(args, null, 2))}`,
				0,
				0,
			);
		}
		const summary = toolSummary(name, args, "rows");
		return new TruncatedText(
			summary ? `${title} ${theme.fg("muted", summary)}` : title,
		);
	};
}

export function codemodeRenderer(tools: NativeTool[]): ToolRendererResolver {
	const names = new Set(tools.map((tool) => tool.name));
	const compact = (call: { name: string; args: string }) => {
		if (!names.has(call?.name) || typeof call.args !== "string") return call;
		// Codemode stores a JSON preview, which may end before the last argument.
		const clipped = call.args.endsWith("...");
		const args = parseStreamingJson(
			clipped ? call.args.slice(0, -3) : call.args,
		);
		const summary = toolSummary(call.name, args);
		return { ...call, args: clipped ? `${summary} …`.trim() : summary };
	};
	return (name, next) => {
		const native = next();
		const draw = native?.renderResult;
		if (name !== "codemode" || !draw) return native;
		return {
			...native,
			renderResult(result, options, theme, context) {
				const calls: { name: string; args: string }[] | undefined =
					result.details?.calls;
				if (
					!options.expanded &&
					Array.isArray(calls) &&
					calls.some((call) => names.has(call?.name))
				) {
					result = {
						...result,
						details: { ...result.details, calls: calls.map(compact) },
					};
				}
				return draw(result, options, theme, context);
			},
		};
	};
}

export function renderResult(
	name: string,
): NonNullable<ToolRenderers["renderResult"]> {
	return (result, { expanded }, theme, context) => {
		const view = new Container();
		if (name === "transfer" && result.details?.device) {
			const title = transferTitle(
				context.args,
				result.details.device,
				result.details,
			);
			context.state.header?.setText(theme.fg("toolTitle", theme.bold(title)));
		}
		const rows = resultRows(
			name,
			context.args,
			result.content,
			result.details,
			expanded,
			(bytes) => theme.fg("dim", formatSize(bytes)),
		);
		if (name === "remote_call" && !expanded && !context.isPartial) {
			const action = toolSummary(name, context.args, "rows", result.details);
			const note = !rows[0]?.title && rows[0]?.summary;
			view.addChild(
				new TruncatedText(
					theme.fg("toolTitle", theme.bold(name)) +
						theme.fg("accent", ` ${action}`) +
						(note ? theme.fg("muted", `  ${note}`) : ""),
				),
			);
		}
		for (const row of rows) {
			if (row.title) {
				const icon = row.isError
					? theme.fg("error", "✗")
					: theme.fg("success", "✓");
				const summary = row.summary
					? theme.fg("muted", `  ${row.summary}`)
					: "";
				view.addChild(new TruncatedText(`${icon} ${row.title}${summary}`));
			}
			for (const file of row.files ?? []) {
				view.addChild(new Text(theme.fg("accent", file.path), 0, 0));
				view.addChild(new Text(renderDiff(fileDiff(file)), 0, 0));
			}
			const body = row.content
				.flatMap((block) => (block.type === "text" ? [block.text] : []))
				.join("\n");
			if (!body) continue;
			const text = new Text(
				theme.fg(
					(row.isError ?? context.isError) ? "error" : "toolOutput",
					body,
				),
				0,
				0,
			);
			view.addChild(
				expanded ? text : preview(text, theme, row.shell || row.isError),
			);
		}
		return view;
	};
}
