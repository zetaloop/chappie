import { hostname } from "node:os";
import { parseStreamingJson } from "@earendil-works/pi-ai";
import {
	formatSize,
	type ToolRendererResolver,
	type ToolRenderers,
} from "@earendil-works/pi-coding-agent";
import { Container, Text, TruncatedText } from "@earendil-works/pi-tui";
import type { NativeTool } from "./local.ts";
import { resultRows, toolSummary } from "./presentation.ts";
import { transferTitle } from "./transfer.ts";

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
		for (const row of resultRows(
			name,
			context.args,
			result.content,
			result.details,
			expanded,
			(bytes) => theme.fg("dim", formatSize(bytes)),
		)) {
			if (row.title) {
				const icon = row.isError
					? theme.fg("error", "✗")
					: theme.fg("success", "✓");
				const summary = row.summary
					? theme.fg("muted", `  ${row.summary}`)
					: "";
				view.addChild(new TruncatedText(`${icon} ${row.title}${summary}`));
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
			if (expanded) view.addChild(text);
			else
				view.addChild({
					render(width) {
						const lines = text.render(width);
						return lines.length > 5
							? [
									...lines.slice(0, 5),
									theme.fg("muted", `… (${lines.length - 5} more lines)`),
								]
							: [...lines];
					},
					invalidate: () => text.invalidate(),
				});
		}
		return view;
	};
}
