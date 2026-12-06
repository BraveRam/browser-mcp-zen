# Plan: Switch `browser-mcp-zen` to Native WebExtension + Experiment API

## Why Switch from BiDi (`--remote-debugging-port=9222`)
- Inspected Zen `1.24.3b` (`RemoteAgent.sys.mjs` & `libxul.so`): launching Zen with `--remote-debugging-port=9222` sets `isBrowserAutomationRunning = true`, forcing `navigator.webdriver = true` on every tab (even with no MCP connected), which breaks Cloudflare Turnstile.
- Inspected Zen `1.24.3b` (`AppConstants.sys.mjs` & `greprefs.js`): `MOZ_REQUIRE_SIGNING = false`, `xpinstall.signatures.required = false`, and `extensions.experiments.enabled = true` are enabled by default.
- Switching to a Firefox WebExtension + Native Messaging removes `--remote-debugging-port=9222` completely (`navigator.webdriver === false`) while keeping multi-chat concurrency and all 40 MCP tools.

## Target Architecture
- **Reuse untouched**: `src/mcp/tools.mjs`, `src/mcp/server.mjs`, `src/security/*`, `src/zen/tab-registry.mjs`, `src/zen/page-scripts.mjs`.
- **New `extension/`** (MV2/MV3 WebExtension ID `browser-mcp-zen@braveram.local`):
  - Standard APIs: `tabs`, `tabGroups`, `cookies`, `contextualIdentities`, `scripting` (`executeScript` in `world: "MAIN"` for `PAGE_SCRIPTS`, bypassing page CSP), `webRequest` (for `wait_for_network`), `runtime.connectNative`.
  - Privileged `experiment_apis` (`zenMcpInput`, ~150 lines) filling Firefox's lack of `chrome.debugger`:
    - **Trusted input (`isTrusted: true`)**: `windowUtils.sendMouseEvent` / `sendWheelEvent` / `nsITextInputProcessor` for `click`, `double_click`, `right_click`, `hover`, `click_xy`, `scroll`, `press_key`, `fill` fallback.
    - **File upload**: `File.createFromFileName(path)` attached to target `<input type="file">` (after Node `path-confinement.mjs` validation).
    - **Native dialogs**: Parent-process modal/prompt observer (`DOMWillOpenModalDialog` / `common-dialog-loaded`) implementing `handle_dialog` + `beforeunload` Stay-by-default.
    - **Background screenshots**: `browsingContext.currentWindowGlobal.drawSnapshot()` -> PNG data URL without stealing focus.
- **New `bin/native-host.mjs` + `src/ipc/native-broker.mjs`**:
  - Zen spawns `bin/native-host.mjs` via Native Messaging (`UInt32LE` length + UTF-8 JSON on stdin/stdout).
  - `native-host.mjs` owns `TabRegistry`, domain/path policy enforcement, and the `0o600` Unix domain socket (`~/.cache/browser-mcp-zen/broker.sock`) that Antigravity's stdio `bin/cli.mjs` workers connect to concurrently.
- **New `bin/install-zen-ext.mjs`**:
  - Installs packaged `.xpi` into `<ZenProfile>/extensions/browser-mcp-zen@braveram.local.xpi`.
  - Writes `com.braveram.browser_mcp_zen.json` into Zen's `XREUserNativeManifests` directory (`~/.mozilla/native-messaging-hosts/` or `~/.config/zen/native-messaging-hosts/`, verified in Phase 1).

## Phases
1. **Phase 1 — Live Zen Spike**: Verify `XREUserNativeManifests` path, persistent unsigned `.xpi` install with `experiment_apis`, `runtime.connectNative` roundtrip, and `navigator.webdriver === false`.
2. **Phase 2 — Native Host & Socket Broker**: Implement length-prefixed Native Messaging codec + Unix socket server in `bin/native-host.mjs`, update `bin/cli.mjs` client gateway (clean error when Zen/extension isn't open).
3. **Phase 3 — Privileged `zenMcpInput` Experiment**: Build and unit/live-test `isTrusted: true` mouse/wheel/key events, file input attachment, `drawSnapshot` PNG capture, and modal/`beforeunload` prompt handling.
4. **Phase 4 — Adapt Handlers**: Wire `navigation`, `input`, `dom-script`, and `storage` handlers onto WebExtension RPCs + `PAGE_SCRIPTS` while preserving all 40 tool contracts.
5. **Phase 5 — Cut Over & E2E Verify**: Remove `zen-mcp.desktop` (`zen.desktop` handles daily browsing + MCP together), add live Zen extension e2e test (`navigator.webdriver === false` asserted), run full suite, commit & push to `BraveRam/browser-mcp-zen`.
