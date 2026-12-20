# Setup and configuration

Run `chappie` on one computer to start the broker. A local MCP client or [otunnel](https://github.com/zetaloop/otunnel) can start it for you over stdio. On [other devices](#multiple-devices), set `connect` to the broker's address.

## Antigravity

Install Chappie on the Antigravity device and register the plugin:

```sh
pnpm add -g @zetaloop/chappie --config.minimum-release-age=0
agy plugin install https://github.com/zetaloop/chappie
```

Enable [`localTools`](#configuration) to control other agents from Antigravity. Desktop and the CLI share the plugin. Both run `chappie` from your `PATH`, so you can update it with your package manager.

## Claude Code

Install the plugin from the Chappie marketplace:

```sh
claude plugin install chappie --marketplace zetaloop/chappie
```

Add Remote to the model picker in `~/.claude/settings.json`:

```json
{
  "modelPicker": {
    "options": [{ "model": "remote", "label": "Remote" }]
  }
}
```

In Claude Code, open `/model`, highlight **Remote**, and press `s` to select it for this session only. Switch back to your preferred model to continue the same conversation locally.

## Codex

On the computer running Codex, install Chappie and its plugin. Codex uses `npm` to download the plugin.

```sh
pnpm add -g @zetaloop/chappie --config.minimum-release-age=0
chappie codex setup
codex plugin marketplace add zetaloop/chappie
codex plugin add chappie@chappie
```

To control other agents from Codex, enable [`localTools`](#configuration).

To let another assistant start a Remote session in Codex, add Chappie's provider to `~/.codex/config.toml` or `$CODEX_HOME/config.toml`:

```toml
[model_providers.chappie]
name = "Chappie"
base_url = "http://127.0.0.1:24275/v1"
```

To make Remote the default for new Codex conversations, also add these settings at the top of the file:

```toml
model_provider = "chappie"
model = "remote"
model_catalog_json = "~/.chappie/codex.json"
```

Restart the Codex app after changing the provider settings. Existing conversations keep their original provider. Open a Chappie conversation or send the first message in a new one to make it available for remote control.

The first remote request in an idle conversation can take about 10 seconds. If you stop a turn in the app, send a message there to resume remote work. Cancelling a remote request doesn't stop a command already running in the app.

To switch back, restore your previous `model_provider`, `model`, and `model_catalog_json` settings and restart the app.

### Codex service

| Chappie setting   | Default                    | Purpose                                                      |
| ----------------- | -------------------------- | ------------------------------------------------------------ |
| `codex.port`      | `24275`                    | Local provider HTTP port; match `base_url` in Codex.         |
| `codex.appServer` | Default CLI control socket | CLI app-server endpoint: `unix://<path>` or a WebSocket URL. |

## DeepSeek Harness

Open Desktop once to create its profile, then quit the app and run:

```sh
dsh plugin --profile desktop add @zetaloop/chappie
```

Reopen Desktop and select **Remote** under **Chappie**.

## OpenCode

Chappie discovers OpenCode's local background service automatically. For a standalone server, set `opencode.url` in [Chappie's configuration](#configuration) to its HTTP address and `opencode.password` when authentication is enabled.

## Configuration

The broker and plugins read `~/.chappie/config.json` at startup.

| Setting               | Default      | Used by       | Purpose                                                                                |
| --------------------- | ------------ | ------------- | -------------------------------------------------------------------------------------- |
| `listen`              | `false`      | Broker        | Accept TCP connections; `true` uses port `24274`, or supply a port number.             |
| `http`                | `false`      | Broker        | Serve [Streamable HTTP](#streamable-http) alongside stdio.                             |
| `connect`             | Local socket | Clients       | Broker hostname, optionally followed by `:port`.                                       |
| `localTools`          | `false`      | Agent plugins | Add [tools for controlling other sessions](tools.md#local-tools) alongside `transfer`. |
| `idleReminderMinutes` | `10`         | Agent plugins | Minutes to wait for the next remote action before showing a reminder; `0` disables it. |

### Streamable HTTP

Set `"http": true` in `~/.chappie/config.json` and start or restart the broker. The MCP endpoint is `/mcp` on `~/.chappie/mcp.sock` (on Windows, the broker's named pipe with `-mcp` appended).

Anyone with access to this socket can run tools in connected workspaces. For remote access, use an authenticated HTTPS proxy. For example, configure [Cloudflare Tunnel](https://developers.cloudflare.com/tunnel/concepts/routing/#supported-protocols) with a service such as `unix:/home/alex/.chappie/mcp.sock` and [Access token validation](https://developers.cloudflare.com/tunnel/reference/origin-parameters/#access). Enter `https://<hostname>/mcp` in the client.

To start `cloudflared` with [otunnel](https://github.com/zetaloop/otunnel), set `cloudflared.token` in the profile that runs `chappie`. Reference the token by environment variable (`env:TUNNEL_TOKEN`) or absolute file path (`file:/home/alex/.config/tunnel-client/chappie.token`).

For Gemini with [Cloudflare Access Managed OAuth](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/managed-oauth/), allow all six [Google redirect URLs](https://developers.google.com/connected-apps/mcp/oauth#authorization-code) in dynamic client registration, including the sandbox and test domains. Leave the client ID and secret blank in Gemini.

### Multiple devices

On the computer running the broker, enable TCP connections on a trusted network:

```json
{ "listen": true }
```

On each other device:

```json
{ "connect": "<broker>.local" }
```

### Connection status

Pi, Oh My Pi, and OpenCode show `chp:ok` for a local socket or named pipe and `chp:lo` for a TCP connection. `chp:..` means connecting and `chp:xx` means disconnected.

During a request, an arrow replaces the last letter. `↑` marks requests the agent sends, `↓` marks requests it receives, and `↕` means both are happening at once.

### Starting sessions

A connected plugin lets you start new sessions on that device, even when the agent is using its usual model. On a device with `connect` configured, run `chappie` to keep it available when all agents are closed.

DeepSeek Harness opens the session in Desktop. Other agents open in a new terminal on the user's desktop. On Linux, this requires `xdg-terminal-exec`.
