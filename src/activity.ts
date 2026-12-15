export interface Source {
	clientId?: string;
	label: string;
	requestId?: string;
}

export interface Activity extends Partial<Source> {
	event?: string;
}

export function source(
	clientId: string | undefined,
	requestId: unknown,
	label: string,
): Source {
	return {
		...(clientId ? { clientId } : {}),
		label,
		...(typeof requestId === "string" ? { requestId } : {}),
	};
}

export function sourceLabel({ clientId, label, requestId }: Source): string {
	if (!clientId) return label;
	const workflow = requestId?.match(/^wfr_([^/]+)\//)?.[1];
	return `${label} ${clientId.slice(-4)}${workflow ? `(${workflow.slice(-4)})` : ""}`;
}
