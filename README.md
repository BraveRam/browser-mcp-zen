# browser-mcp-zen

`browser-mcp-zen` connects an MCP client to your live Mozilla Zen browser over an MV2 WebExtension and a Node Native Messaging host. Zen runs without `--remote-debugging-port`, so `navigator.webdriver` stays `false` during normal browsing and interactive verification checks.

## Install the extension and configure your MCP client

You need Node.js 20 or newer and Mozilla Zen.

1. Clone the repository and install dependencies.

```bash
git clone https://github.com/BraveRam/browser-mcp-zen.git
cd browser-mcp-zen
npm install
```

2. Run the installer to write the extension `.xpi`, the Native Messaging manifest, and the required `user.js` preferences into your active Zen profile.

```bash
node bin/install-zen-ext.mjs
```

3. Quit and reopen Zen so the browser loads `user.js` and `browser-mcp-zen@braveram.local.xpi`.

4. Add `browser-mcp` to your MCP client configuration.

```json
{
	"mcpServers": {
		"browser-mcp": {
			"command": "node",
			"args": ["/absolute/path/to/browser-mcp-zen/bin/cli.mjs"]
		}
	}
}
```

## Verify the installation

To confirm that the `.xpi`, `~/.mozilla/native-messaging-hosts/com.braveram.browser_mcp_zen.json`, and `user.js` block match the repository, run the installer check.

```bash
node bin/install-zen-ext.mjs --check
```

To run the automated unit tests and headless Zen test suite, run `npm test`.

```bash
npm test
```

## Uninstall the extension

To remove the `.xpi`, the Native Messaging manifest, and the `browser-mcp-zen` block from `user.js`, run the uninstaller and restart Zen.

```bash
node bin/install-zen-ext.mjs --uninstall
```

## How the bridge works

When Zen starts, `extension/background.js` opens a Native Messaging port to `bin/native-host.mjs`. That host listens on a `0o600` Unix domain socket (`$XDG_RUNTIME_DIR/bmcp-zen.sock` by default) and isolates tabs, cookies, and file-path checks per MCP session.

Each MCP client runs `bin/cli.mjs`, which connects to the Unix domain socket so multiple chats can use Zen concurrently. Inside Zen, the `zenMcpInput` experiment (`extension/zen-mcp-input/`) dispatches trusted mouse, wheel, and keyboard input, attaches local files, captures tab screenshots, forwards console entries, and handles `alert`, `confirm`, `prompt`, and `beforeunload` dialogs.

Zen sets `MOZ_REQUIRE_SIGNING` to `false` at build time, so `bin/install-zen-ext.mjs` can install an unsigned `.xpi` with `experiment_apis` directly into your profile. Mozilla Add-ons rejects third-party extensions that declare `experiment_apis`, so this extension is distributed from GitHub rather than the add-on store.

## Options and environment variables

- Pass `--profile <path>` to `bin/install-zen-ext.mjs` to target a specific Zen profile directory instead of the auto-detected default.
- Pass `--socket <path>` to `bin/cli.mjs`, or set `ZEN_SOCKET_PATH`, to override the default Unix domain socket path.
- Set `ZEN_ISOLATE_CONTAINERS=1` in the native host environment to create a separate Firefox container per MCP session instead of sharing your default cookies.
