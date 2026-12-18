export interface Source {
  clientId?: string;
  label: string;
  requestId?: string;
}

export interface Activity extends Partial<Source> {
  event?: string;
}

export function source(clientId: string | undefined, requestId: unknown, label: string): Source {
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

const relative = new Intl.RelativeTimeFormat("en");

export function lastActive(time: number, now: number) {
  const minutes = Math.floor((now - time) / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return relative.format(-minutes, "minute");
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return relative.format(-hours, "hour");
  return relative.format(-Math.floor(hours / 24), "day");
}

interface Entry {
  parentId: string | null;
  timestamp: string;
  type: string;
  message?: { role: string; content?: unknown; attribution?: unknown };
}

export function hasContent(content: unknown) {
  return typeof content === "string"
    ? !!content
    : Array.isArray(content) && content.some((block) => block.type !== "text" || block.text);
}

export function branchActivity(store: {
  getLeafEntry(): Entry | undefined;
  getEntry(id: string): Entry | undefined;
}) {
  let entry = store.getLeafEntry();
  while (entry) {
    if (entry.type === "reset_boundary") return;
    if (entry.type === "message" && entry.message) {
      const { role, content, attribution } = entry.message;
      if (
        role === "toolResult" ||
        (role === "user" && attribution !== "agent" && hasContent(content)) ||
        (role === "assistant" && hasContent(content))
      )
        return Date.parse(entry.timestamp);
    }
    entry = entry.parentId ? store.getEntry(entry.parentId) : undefined;
  }
}
