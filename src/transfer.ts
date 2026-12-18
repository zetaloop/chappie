import type { TransferDetails, TransferInput } from "./files.ts";

export function transferTitle(value: unknown, device: string, details?: TransferDetails) {
  const args = (value ?? {}) as Partial<TransferInput>;
  const from = args.files
    ? "Attachments"
    : args.from
      ? (details?.from?.device ?? "Session")
      : device;
  const to =
    args.files || args.from
      ? device
      : args.to
        ? (details?.to?.device ?? "Session")
        : details?.fileRecipient;
  return to ? `${from} → ${to}` : "Export files";
}

export function transferRows(
  value: unknown,
  details: TransferDetails,
  formatSize: (bytes: number) => string,
) {
  const args = (value ?? {}) as Partial<TransferInput>;
  const paths = args.paths ?? [];
  const row = (path: string, bytes?: number, error?: string) => {
    const size = bytes === undefined ? "" : `  ${formatSize(bytes)}`;
    const text = error ? `${path}\n${error}` : path + size;
    return {
      content: [{ type: "text" as const, text }],
      isError: error !== undefined,
    };
  };
  if (details.files.length)
    return details.files.map((file, i) => {
      const source = args.to ? paths[i] : (args.from?.paths[i] ?? args.files?.[i]?.file_name);
      const path = source ? `${displayPath(source)} → ${file.path}` : file.path;
      return "error" in file ? row(path, undefined, file.error) : row(path, file.bytes);
    });
  const sources = paths.length ? paths : details.resources.map((resource) => resource.name);
  return sources.map((path, i) => {
    const dest = args.to?.paths[i];
    const source = displayPath(path);
    return row(dest ? `${source} → ${dest}` : source, details.resources[i]?.size);
  });
}

export function displayPath(path: string): string {
  if (!path.startsWith("chappie://")) return path;
  const name = path.slice(path.lastIndexOf("/") + 1);
  try {
    return decodeURIComponent(name);
  } catch {
    // A streaming argument can end midway through an encoded character.
    return name;
  }
}
