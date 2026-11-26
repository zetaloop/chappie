import type { Context } from "@deepseek-ai/cordis";
import type {} from "@deepseek-ai/dsh-client-ui-workspace/client";
import type { SessionId } from "@deepseek-ai/dsh-session";

export const inject = ["uiWorkspace"];

export function apply(ctx: Context) {
	if (location.protocol !== "dsh-app:") return;
	const source = new EventSource("/api/chappie/launch");
	source.onmessage = (event: MessageEvent<SessionId>) =>
		ctx.uiWorkspace.openSession(event.data);
	ctx.effect(() => () => source.close());
}
