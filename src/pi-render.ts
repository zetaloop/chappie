import { parseStreamingJson } from "@earendil-works/pi-ai";
import type {
	ToolRendererResolver,
	ToolRenderers,
} from "@earendil-works/pi-coding-agent";
import { Text, TruncatedText } from "@earendil-works/pi-tui";
import type { NativeTool } from "./local.ts";
import { toolSummary } from "./presentation.ts";

export function renderCall(
	name: string,
): NonNullable<ToolRenderers["renderCall"]> {
	return (args, theme, context) => {
		const title = theme.fg("toolTitle", theme.bold(name));
		if (context.expanded && args && Object.keys(args).length) {
			return new Text(
				`${title}\n${theme.fg("muted", JSON.stringify(args, null, 2))}`,
				0,
				0,
			);
		}
		const summary = toolSummary(name, args);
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
