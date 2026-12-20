# Chappie

The broker CLI and all agent integrations ship in one TypeScript package.

## Architecture

Adapters for remote targets implement `Host` using the agent's own session data and execution callbacks. `Session` handles provider output, user input, file operations, and requests from both MCP clients and other agents.

Plugins and standalone processes use `Client` to register their device. The broker sends launch requests to a client on the selected device and returns the session once it registers.

The stdio and Streamable HTTP endpoints share one broker. `sessionId` selects the target workspace. On stdio, ChatGPT's `openai/session` identifies the conversation that owns a saved default and any deferred results.

Any agent session can send requests. Only sessions using the Chappie provider register as targets.

`Session` queues tool calls and assistant messages. The host schedules tools within each batch. `Session.generate` gives each model request its own output stream so replies can bypass the queue when an operation needs a summary or title to finish.

The host stores the transcript. `Session` keeps resource descriptors with the original file paths or image bytes. The broker routes reads to the connection that published the resource, even if that session isn't a remote target. Each device resolves its own paths.

Pi, OMP, and DeepSeek Harness register native model adapters. DeepSeek Harness creates and opens sessions in the running Desktop app. OpenCode's plugin and AI SDK provider share a session map.

Codex uses a local Responses service. Chappie controls threads on the connected app-server directly. For threads loaded by another local Codex process, it uses the native input queue and reads turn completion events from the rollout.

Claude Code's mod and its MCP tools share one `Session` through a local helper. Antigravity's Desktop and CLI share a controller plugin and identify the calling workspace from native MCP request metadata.

Chappie stores configuration and broker state in `~/.chappie`. Clients connect over Unix sockets or Windows named pipes locally and TCP across devices.

## Development

Use `pnpm format`, `pnpm check`, and `pnpm build`. The build bundles runtime dependencies and leaves host SDKs external so plugins use the same SDK instances as the host.

Version tags produce a release draft with the npm package and a ZIP of the same files. Manual runs can build the archives alone or create a draft. Publishing the draft publishes the package to npm.
