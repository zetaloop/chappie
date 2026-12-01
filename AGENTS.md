# Chappie

Chappie connects ChatGPT and native coding-agent sessions. One TypeScript package contains the broker CLI and host integrations.

## Architecture

`Host` supplies native session data and execution callbacks. `Session` handles request ordering, provider output, input delivery, and file operations. Adapters translate native events and records into these shared structural interfaces.

`Client` provides device registration and terminal launching for plugins and standalone processes. The broker routes a launch to an available client on the requested device and returns the newly registered session.

The broker owns ChatGPT conversation bindings, pending results, and resource routes. Agent sessions connect as requesters; those using the Chappie provider also register as targets. ChatGPT and local tools use the same session operations.

Requests are ordered per session, with execution inside a tool batch managed by the host. Host generation requests carry their original input through a separate output stream, allowing replies to arrive during an active operation.

Native transcripts remain in their host's storage. `Session` owns resource descriptors and their file pointers or image bytes; the broker routes reads to the producing connection, including unregistered requesters. Transfers use those connections so each device resolves its own paths.

Pi and OMP register native streaming providers. OpenCode's plugin and AI SDK provider share a session map. The Codex plugin owns a local Responses service. It controls desktop sessions through the App's collaboration IPC and CLI sessions through their app-server connection. Skill queries use an existing CLI connection or a short-lived native app-server process.

The Claude Code mod routes Remote model requests to a per-session Messages service. Claude Code executes the returned tool calls in its native loop. The plugin's stdio MCP server runs collaboration tools on the same `Session` over a local socket.

Configuration and persisted broker state live in `~/.chappie`. Session connections use Unix sockets or Windows named pipes locally and TCP across devices.

## Development

Use `pnpm format`, `pnpm check`, and `pnpm build`. The build bundles runtime dependencies and leaves host SDKs external so adapters share the host's runtime instances.

Version tags produce a release draft with the npm package and a ZIP of the same files. Manual runs can build the archives alone or create a draft. Publishing the draft publishes the package to npm.
