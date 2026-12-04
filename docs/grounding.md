# Grounding: `@agent360/browser-mcp` to Mozilla Zen `1.24.3b` WebDriver BiDi

## Goal & Scope
Build `browser-mcp-zen` under `/home/plxor/Documents/antigravity/browser-mcp-zen` (Node >= 20 ESM, `@modelcontextprotocol/sdk`, `ws` / native `WebSocket`) so Antigravity's `browser-mcp` controls the user's live native **Mozilla Zen `1.24.3b`** (`/home/plxor/.local/opt/zen/zen` launched via `/home/plxor/.local/share/applications/zen.desktop` with `--remote-debugging-port=9222`), preserving the 40 MCP tool contracts in `/home/plxor/Documents/antigravity/dazzling-curie/browser-mcp/mcp-server/tools.js`.

## Existing MCP Contract (Reference Repo `/home/plxor/Documents/antigravity/dazzling-curie/browser-mcp`)
- `mcp-server/tools.js`: 40 tools (`3` server-local: `browser_about`, `browser_provide_feedback`, `browser_extract_token`; `37` dispatched via `methodMap` in `mcp-server/index.js`).
- `mcp-server/index.js`:
  - Per-tool timeouts: `ask_user` = `(timeout || 120000) + 5000`, `solve_captcha` = `60000`, `extract_list` = `180000`, others = `30000`.
  - Filesystem confinement inside `process.cwd()` via `realpathSync.native` + `lstatSync` (reject symlinks & `nlink > 1` hardlinks) for `upload_file`, `drop_file`, and `browser_screenshot({ path })`.
  - `NAV_DIALOG_FEJL` Set promotes `ok: false` + matching `error` string to `isError: true`.
  - `browser_screenshot` expects `{ image: 'data:image/png;base64,...', viewport?: { css_width, css_height, device_pixel_ratio, image_width?, image_height? } }`.
  - `browser_extract_token` calls `navigate` and reads `nav.title`.
- `mcp-server/vagt.js`: Pure ancestor-PID watchdog (`forfaedreKaede`, `ledErDoedt`) ensuring MCP stdio processes clean up when parent chat dies; 4h idle shutdown (`tomgangsvagt`).
- `extension/background.js`: Session tab ownership (`MAX_TABS_PER_SESSION = 20`), OAuth popup adoption (`OAUTH_DOMAINS`), `get_new_tab`, shadow-DOM & modal-first `klikMaal`/`parseSelector`, `daekketAf`/`daekketVed` occlusion check, `armerMaalVagt` + `landed`/`maybe_landed`, `armerTastBevis`, `_valueTracker` check on `fill`, `dialogKoordinator`, `armerFilSkiftISiden`, `ask_user` isolated shadow overlay, host-scoped cookies, `credentials: 'omit'` `fetch`.

## Verified Zen `1.24.3b` WebDriver BiDi Capabilities & Constraints
Probed live against `/home/plxor/.local/opt/zen/zen --headless --remote-debugging-port=<port>`:
- **Endpoint**: `ws://127.0.0.1:<port>/session` (W3C WebDriver BiDi; `/json/version` returns 404).
- **1-Active-Session Hard Limit**: Second concurrent `session.new` fails with `Maximum number of active sessions`. Closing WS without `session.end` wedges the session; `session.end` releases it cleanly (preserving open tabs, though context UUIDs regenerate on next `session.new`).
- **Dialogs**: Must pass `capabilities: { alwaysMatch: { unhandledPromptBehavior: { alert: "ignore", confirm: "ignore", prompt: "ignore", beforeUnload: "ignore" } } }` to `session.new`; `browsingContext.userPromptOpened` + `browsingContext.handleUserPrompt` support all 4 prompt types including `beforeunload` (blocking `browsingContext.navigate` until answered).
- **Contexts & Containers**: `browsingContext.getTree` lists tab UUIDs, numeric child `iframe` IDs, `originalOpener`, `userContext`, `clientWindow`. `browsingContext.create({ type: "tab", background?, userContext? })` works; `type: "window"` **fails** (`openWindow() not supported in Zen`). `browser.getUserContexts` / `createUserContext` / `removeUserContext` work (Containers). Closing the last tab emits `contextCreated` for a fresh `about:blank` replacement tab.
- **Scripts & CSP**: `script.evaluate`, `script.callFunction`, and `script.addPreloadScript` (both main realm and `sandbox: "<name>"`) execute cleanly even under `default-src 'none'; script-src 'none'` CSP.
- **Input & Files**: `input.performActions` works for mouse (`button: 0` / `2`), keyboard (`\uE009` Control, `\uE008` Shift, `\uE00A` Alt, `\uE03D` Meta), and wheel (requires `browsingContext.activate`; scrolls 2x in headless). `input.setFiles` works (NOT `browsingContext.setFiles`). `input.fileDialogOpened` fires on native file-picker clicks and supplies `{ context, element: { sharedId }, multiple }`.
- **Network, Storage, Console, Screenshots**:
  - `network.addDataCollector({ dataTypes: ["response"], maxEncodedDataSize })` + `network.beforeRequestSent` / `responseCompleted` + `network.getData` retrieve response bodies cleanly.
  - `storage.getCookies` / `setCookie` / `deleteCookies` work (`sameSite` strictly `"none" | "lax" | "strict" | "default"` — must map Chrome `"no_restriction"` -> `"none"`).
  - `log.entryAdded` emits console entries.
  - `browsingContext.captureScreenshot` returns base64 PNG; `browser.getClientWindows` / `setClientWindowState` work.
  - `browsingContext.locateNodes` supports `css` and `xpath`, NOT `innerText`.
