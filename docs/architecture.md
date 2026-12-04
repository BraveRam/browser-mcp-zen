# `browser-mcp-zen` Synthesized Architecture

## Synthesis Decision
- **Base:** Candidate 1 (`inherit`) module topology, branded domain contracts, `ToolSpec` single source of truth, `TabRegistry.reconcileTree()` resilience, and split domain handlers (`navigation`, `input`, `dom-script`, `storage`).
- **Grafts from Candidate 3 (`flash`):**
  1. `0o600` Unix socket permissions and `ownerPid` re-adoption in `src/ipc/broker.mjs`.
  2. Per-tab operation serialization (`withTabLock(tabId, fn)`) alongside the short global `withInputLock(fn)`.
  3. `bidi.once(eventMethod, predicate, timeoutMs)` helper on `BiDiTransport`.
  4. Opt-in `ZEN_ISOLATE_CONTAINERS=1` container mode (default `false` so chats run in the user's real signed-in Zen session).
- **Dropouts / Judge Note:** Candidate 2 (`pro`) stalled and was excluded (`N-1`). Phase C cross-judge was skipped because Antigravity's available pool shares the Gemini model family (`per arena/SKILL.md`).

## Interface Contracts Between Parallel Workstreams

### 1. `src/domain/types.mjs` (Shared by all)
Exports constants (`MAX_TABS_PER_SESSION = 20`, `MAX_CONSOLE_LOGS = 200`, `OAUTH_DOMAINS`, `NAV_DIALOG_ERRORS`), errors (`PathConfinementError`, `BiDiSessionError`, `ZenCapabilityError`), and JSDoc domain typedefs (`TabId`, `ContextId`, `ChatId`, `UserContextId`, `TabRecord`, `ChatSession`, `BrowserGateway`).

### 2. `src/bidi/transport.mjs`
`createBiDiTransport({ url, wsFactory?, logger? })` -> `{ ensureSession(), send(method, params?, timeoutMs?), onEvent(method, handler), once(method, predicate, timeoutMs), close(), isConnected(), getSessionId() }`

### 3. `src/zen/tab-registry.mjs` (Worker A)
`createTabRegistry({ maxTabsPerSession = 20, maxConsoleLogs = 200, oauthDomains = OAUTH_DOMAINS })` ->
- `ensureChat(chatId, opts?)` / `getChat(chatId)` / `releaseChat(chatId)` / `adoptChatByPid(ownerPid, newChatId)`
- `registerTab(info)` / `getByTabId(tabId)` / `getByContextId(contextId)` / `getActiveTabForChat(chatId, tabId?)` / `listTabsForChat(chatId)` / `setActiveTab(chatId, tabId)` / `removeTab(tabId)`
- `resolveOrCreateTargetTab(chatId, ctx, opts?)` helper contract handled in `session-host` / `navigation` using `getActiveTabForChat`
- `onContextCreated(ev)` / `onContextDestroyed(contextId)` / `onContextNavigated(contextId, url, title?)` / `reconcileTree(treeNodes)`
- `setLastCreated(contextId, openerContextId?)` / `getLastCreatedForChat(chatId)`
- `pushConsoleLog(contextId, entry)` / `getConsoleLogs(tabId, count)`
- `setOpenPrompt(contextId, prompt)` / `getOpenPrompt(contextId)` / `clearOpenPrompt(contextId)`
- `armDialog(contextId, spec)` / `consumeArmedDialog(contextId)`
- `pushNetworkEntry(contextId, entry)` / `getNetworkEntries(contextId)`
- `armFileDialog(contextId, timeoutMs)` / `onFileDialogOpened(ev)`

### 4. `src/zen/page-scripts.mjs` (Worker A)
Exports `PAGE_SCRIPTS` — self-contained pure functions/strings runnable via BiDi `script.callFunction` (`target: { context }` or `sandbox`):
- `resolveAndCheckTarget(selector, opts)` -> `{ found, hidden?, rect?, center?, covered?, covered_by?, tag?, id?, text?, scrolled?, inViewport? }` (CSS + `text=` + `tag:text()`, open shadow DOM piercing, visible modal-first, 3x rect settle support, `daekketAf` hit-test)
- `resolveElementRef(selector)` -> returns DOM `Element` directly for `input.setFiles` / BiDi `sharedId`
- `armPointerGuard(x, y, types, allowInner)` / `readPointerGuard()`
- `armKeyGuard(expectedKey)` / `readKeyGuard()`
- `armFileChangeGuard(selector)` / `readFileChangeGuard()`
- `readPageContent(format, selector, maxChars)`
- `extractListRound(rowSelector, containerSelector, seenKeys, scrollStep)`
- `fillInputElement(selector, value)` (handles `contenteditable`, native value setter, React `_valueTracker`, read-back verification)
- `setDateElement(selector, isoDate, skipPicker)`
- `setComboboxStep(args)` (open/type/select helpers)
- `selectOptionElement(selector, optionTextOrValue)`
- `dismissOverlaysPass(scope)`
- `detectCaptcha()`
- `mountAskUserOverlay(payload)` / `pollAskUserOverlay()` / `unmountAskUserOverlay()`
- `inspectFileInputs(selector)`
- `getViewportMetrics()`
- `getStorageItems(key)` / `setStorageItem(key, value)`
