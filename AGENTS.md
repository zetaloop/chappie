# Chappie

Chappie connects MCP clients and native coding-agent sessions. One TypeScript package contains the broker CLI and host integrations.

## Architecture

`Host` supplies native session data and execution callbacks. `Session` handles request ordering, provider output, input delivery, and file operations. Adapters translate native events and records into these shared structural interfaces.

`Client` provides device registration and terminal launching for plugins and standalone processes. The broker routes a launch to an available client on the requested device and returns the newly registered session.

The stdio and Streamable HTTP endpoints share one broker. A workspace ID selects the target. ChatGPT's conversation ID on stdio identifies the owner of a saved default and any deferred results.

Agent sessions connect as requesters; those using the Chappie provider also register as targets. MCP and local tools use the same session operations.

Requests are ordered per session, with execution inside a tool batch managed by the host. Host generation requests carry their original input through a separate output stream, allowing replies to arrive during an active operation.

Native transcripts remain in their host's storage. `Session` owns resource descriptors and their file pointers or image bytes; the broker routes reads to the producing connection, including unregistered requesters. Transfers use those connections so each device resolves its own paths.

Pi, OMP and DeepSeek Harness register native model adapters. DeepSeek Harness creates and opens sessions in the running Desktop host. OpenCode's plugin and AI SDK provider share a session map.

Codex uses a local Responses service. Chappie controls threads on the connected app-server directly. For threads loaded by another local Codex process, it uses the native input queue and reads turn completion events from the rollout.

Claude Code's mod and its MCP tools share one `Session` through a local helper. Antigravity's Desktop and CLI share a controller plugin and identify the calling workspace from native MCP request metadata.

Configuration and persisted broker state live in `~/.chappie`. Session connections use Unix sockets or Windows named pipes locally and TCP across devices.

## Development

Use `pnpm format`, `pnpm check`, and `pnpm build`. The build bundles runtime dependencies and leaves host SDKs external so adapters share the host's runtime instances.

Version tags produce a release draft with the npm package and a ZIP of the same files. Manual runs can build the archives alone or create a draft. Publishing the draft publishes the package to npm.
