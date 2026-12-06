import { TOOLS, PROVIDER_PAGES } from '../tools.js';
import { DEFAULT_TOOL_TIMEOUT_MS } from '../domain/types.mjs';

export { TOOLS, PROVIDER_PAGES };

const LOCAL_TOOLS = new Set(['browser_about', 'browser_provide_feedback', 'browser_extract_token']);

const FIXED_TIMEOUTS = Object.freeze({
  browser_extract_list: 180_000,
  browser_solve_captcha: 60_000,
});

const FS_GATES = Object.freeze({
  browser_upload_file: 'read_files',
  browser_drop_file: 'read_files',
  browser_screenshot: 'write_screenshot',
});

/**
 * Authoritative catalog derived directly from `src/tools.js` (`TOOLS`) so
 * tool schemas, routing methods, confinement gates, and timeouts stay in sync.
 */
export const TOOL_SPECS = Object.freeze(
  TOOLS.map((schema) => {
    const isLocal = LOCAL_TOOLS.has(schema.name);
    const method = isLocal ? undefined : schema.name.replace(/^browser_/, '');
    const timeoutMs =
      schema.name === 'browser_ask_user'
        ? (args) => (Number(args?.timeout) > 0 ? Number(args.timeout) : 120_000) + 5_000
        : () => FIXED_TIMEOUTS[schema.name] ?? DEFAULT_TOOL_TIMEOUT_MS;
    return Object.freeze({
      name: schema.name,
      kind: isLocal ? 'local' : 'browser',
      method,
      fsGate: FS_GATES[schema.name] ?? null,
      timeoutMs,
      schema,
    });
  }),
);

export const TOOL_BY_NAME = new Map(TOOL_SPECS.map((spec) => [spec.name, spec]));

export const BROWSER_METHOD_MAP = Object.freeze(
  Object.fromEntries(TOOL_SPECS.filter((s) => s.kind === 'browser').map((s) => [s.name, s.method])),
);

/**
 * Resolve execution timeout for a tool spec and argument payload.
 * @param {{ timeoutMs: (args?: Record<string, unknown>) => number }} spec
 * @param {Record<string, unknown>=} args
 * @returns {number}
 */
export function resolveToolTimeout(spec, args) {
  return spec.timeoutMs(args || {});
}

export const ZEN_INSTRUCTIONS = `You control the user's real Mozilla Zen browser through this MCP server (via the browser-mcp-zen MV2 WebExtension and Native Messaging host).

## Key behaviors
- Always use browser_ask_user when you need credentials, 2FA codes, CAPTCHA help, or user choices.
- Close tabs you opened with browser_close_tab when finished. Check browser_list_tabs first before opening duplicates.
- Each chat session tracks its own tabs; Zen runs in a single window (eget_vindue opens a tab instead of a separate OS window).
- Use text-based selectors ("text=Submit", "button:text(Save)") for dynamic SPAs and shadow DOM UIs.
- Use specialized tools for date inputs (browser_set_date), autocompletes (browser_set_combobox), drop zones (browser_drop_file), and overlays (browser_dismiss_overlays).
- When browser_screenshot returns viewport CSS dimensions and devicePixelRatio, scale pixel coordinates into CSS pixels for browser_click_xy.`;
