# Setup and configuration

The `chappie` command runs the broker and MCP server. When `connect` is configured, it runs as a client of that broker instead. Agent plugins also connect from their own devices.

## Antigravity

Install Chappie on the Antigravity device and register the plugin:

```sh
pnpm add -g @zetaloop/chappie --config.minimum-release-age=0
agy plugin install https://github.com/zetaloop/chappie
```

Desktop and the CLI share the plugin and run the `chappie` on your PATH. Update Chappie with your package manager and enable [`localTools`](#configuration) to work through other agents.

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

In an existing Claude Code terminal, open `/model` and press `s` on **Remote** to select it for this session. Select the usual model to take over the same conversation again.

## Codex

On the Codex device, install Chappie, create its model catalog, and add the plugin:

```sh
pnpm add -g @zetaloop/chappie --config.minimum-release-age=0
chappie codex setup
codex plugin marketplace add zetaloop/chappie
codex plugin add chappie@chappie
```

For use with an ordinary model, enable [`localTools`](#configuration). To let connected assistants launch Remote sessions, add Chappie's provider to `~/.codex/config.toml` or `$CODEX_HOME/config.toml`:

```toml
[model_providers.chappie]
name = "Chappie"
base_url = "http://127.0.0.1:24275/v1"
```

To use Remote by default in Codex, also add these settings at the top of the file:

```toml
model_provider = "chappie"
model = "remote"
model_catalog_json = "~/.chappie/codex.json"
```

Restart the Codex app after changing its provider configuration. The plugin starts the local provider service and refreshes the model catalog.

Open an existing Chappie conversation or send the first message in a new one. Existing conversations use their saved provider.

The Codex app checks its queue every 10 seconds, so starting a remote turn can take a few seconds. If you stop a turn in the app, send a message there to resume remote work. Cancelling a remote request doesn't stop a command already running in the app.

To start new conversations with an ordinary model, restore its model, provider, and catalog settings, then restart the app.

### Codex service

| Chappie setting   | Default                    | Purpose                                                      |
| ----------------- | -------------------------- | ------------------------------------------------------------ |
| `codex.port`      | `24275`                    | Local provider HTTP port; match `base_url` in Codex.         |
| `codex.appServer` | Default CLI control socket | CLI app-server endpoint: `unix://<path>` or a WebSocket URL. |

## DeepSeek Harness

Open Desktop once to initialize its profile, then quit the app and run `dsh plugin --profile desktop add @zetaloop/chappie`. Reopen Desktop and select **Remote** under **Chappie**.

## OpenCode

Chappie discovers OpenCode's local background service automatically. For a standalone server, set `opencode.url` in [Chappie's configuration](#configuration) to its HTTP address and `opencode.password` when authentication is enabled.

## Configuration

Settings live in `~/.chappie/config.json` and are read at startup.

Agent plugins provide `transfer` in every session. Enable `localTools` for the complete [local tool set](tools.md#local-tools).

| Setting               | Default      | Used by       | Purpose                                                                                |
| --------------------- | ------------ | ------------- | -------------------------------------------------------------------------------------- |
| `listen`              | `false`      | Broker        | Accept TCP connections; `true` uses port `24274`, or supply a port number.             |
| `http`                | `false`      | Broker        | Serve [Streamable HTTP](#streamable-http) alongside stdio.                             |
| `connect`             | Local socket | Clients       | Broker hostname, optionally followed by `:port`.                                       |
| `localTools`          | `false`      | Agent plugins | Enable collaboration tools.                                                            |
| `idleReminderMinutes` | `10`         | Agent plugins | Minutes to wait for the next remote action before showing a reminder; `0` disables it. |

### Streamable HTTP

Set `"http": true` in `~/.chappie/config.json` and restart the broker. The MCP endpoint is `/mcp` on `~/.chappie/mcp.sock` (on Windows, the broker's named pipe with `-mcp` appended).

Anyone with access to this socket can run tools in connected workspaces. For remote access, use an authenticated HTTPS proxy. For example, configure [Cloudflare Tunnel](https://developers.cloudflare.com/tunnel/concepts/routing/#supported-protocols) with a service such as `unix:/home/alex/.chappie/mcp.sock` and [Access token validation](https://developers.cloudflare.com/tunnel/reference/origin-parameters/#access). Enter `https://<hostname>/mcp` in the client.

To start `cloudflared` with [otunnel](https://github.com/zetaloop/otunnel), set `cloudflared.token` in the profile that runs `chappie`. Reference the token by environment variable (`env:TUNNEL_TOKEN`) or absolute file path (`file:/home/alex/.config/tunnel-client/chappie.token`).

For Gemini with [Cloudflare Access Managed OAuth](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/managed-oauth/), allow all six [Google redirect URLs](https://developers.google.com/connected-apps/mcp/oauth#authorization-code) in dynamic client registration, including the sandbox and test domains. Leave the client ID and secret blank in Gemini.

### Multiple devices

On the broker's device:

```json
{ "listen": true }
```

On each other device:

```json
{ "connect": "<broker>.local" }
```

Connected agents can discover Remote sessions and transfer files across devices.

Run `chappie` with `connect` configured to keep a device available independently of its agents.

### Starting sessions

A connected agent plugin makes its device available for starting sessions, including while using an ordinary model.

DeepSeek Harness opens new sessions in Desktop. Terminal agents open in the device's logged-in desktop and require `xdg-terminal-exec` on Linux.
