import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { NAV_DIALOG_ERRORS } from '../domain/types.mjs';
import {
  TOOLS,
  PROVIDER_PAGES,
  TOOL_BY_NAME,
  resolveToolTimeout,
  ZEN_INSTRUCTIONS,
} from './tools.mjs';
import {
  resolveConstrainedReadFiles,
  resolveConstrainedWritePath,
} from '../security/path-confinement.mjs';

const REPO_URL = 'https://github.com/BraveRam/browser-mcp-zen';
const ISSUE_TEMPLATES = Object.freeze({
  wish: 'wish.yml',
  use_case: 'use-case.yml',
  bug: 'bug.yml',
});

const NPM_LATEST_TTL_MS = 10 * 60 * 1000;

function sliceChars(text, maxChars) {
  return Array.from(String(text)).slice(0, maxChars).join('');
}

function sanitizeFreeText(text, maxChars = 600) {
  const s = String(text ?? '')
    .slice(0, maxChars * 4)
    .toWellFormed()
    .replace(/[^\S\n]+/g, ' ')
    .trim()
    .replace(/[\w.+-]+@[\w-]+(\.[\w-]+)+/g, '[email]');

  // Flatten newlines to catch multi-line numeric sequences while preserving line breaks.
  const flat = s.replace(/\n/g, ' ');
  let out = '';
  let from = 0;
  for (const m of flat.matchAll(/\+?\d[\d ,.\-]{4,}\d/g)) {
    out += s.slice(from, m.index) + '[number]';
    from = m.index + m[0].length;
  }
  return sliceChars(out + s.slice(from), maxChars);
}

function truncateUrl(rawUrl) {
  if (!rawUrl) return null;
  try {
    const parsed = new URL(rawUrl);
    return parsed.origin + parsed.pathname;
  } catch {
    return '(unreadable url)';
  }
}

function fingerprintFeedback(kind, tool, what) {
  const core = String(what)
    .toLowerCase()
    .replace(/\b[0-9a-f]{8,}\b/g, '#')
    .replace(/\d+/g, '#')
    .slice(0, 160);
  return `${kind}|${tool || '-'}|${core}`;
}

function compareSemver(a, b) {
  const pa = String(a).split('.').map(Number);
  const pb = String(b).split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    const diff = (pa[i] || 0) - (pb[i] || 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

function createNpmVersionLookup(pkgName) {
  let cache = null;
  return () => {
    if (process.env.BROWSER_MCP_CHECK_NPM !== '1') return Promise.resolve(null);
    if (cache && Date.now() - cache.at < NPM_LATEST_TTL_MS) {
      return Promise.resolve(cache.version);
    }
    return new Promise((resolve) => {
      execFile('npm', ['view', pkgName, 'version'], { timeout: 6000 }, (err, stdout) => {
        if (err) return resolve(null);
        const v = String(stdout).trim();
        const ok = /^\d+\.\d+\.\d+/.test(v) ? v : null;
        if (ok) cache = { version: ok, at: Date.now() };
        resolve(ok);
      });
    });
  };
}

function buildAboutResult(args, pkgVersion) {
  const intent = args?.intent || 'info';
  const title = args?.title || '';
  const body = args?.body || '';

  const submitUrl =
    intent === 'info' || !Object.hasOwn(ISSUE_TEMPLATES, intent)
      ? `${REPO_URL}/issues/new/choose`
      : `${REPO_URL}/issues/new?template=${ISSUE_TEMPLATES[intent]}` +
        (title ? `&title=${encodeURIComponent(title)}` : '') +
        (body ? `&body=${encodeURIComponent(body)}` : '');

  const instruction =
    intent === 'wish'
      ? `Share this exact submission link with the user as a clickable link, with a short note like "Click to submit your wish - it'll open a pre-filled GitHub issue you can review before submitting": ${submitUrl}`
      : intent === 'use_case'
      ? `Share this exact submission link with the user as a clickable link, with a short note like "Click to share your use-case - pre-filled, you can edit before submitting": ${submitUrl}`
      : intent === 'bug'
      ? `Share this exact bug-report link with the user as a clickable link, with a short note like "Click to report - pre-filled, please add reproduction steps before submitting": ${submitUrl}`
      : `Browser MCP for Mozilla Zen is community-shaped. Open wishlist: ${REPO_URL}/blob/main/WISHLIST.md · Use-cases: ${REPO_URL}/blob/main/USE_CASES.md · Submit anything: ${REPO_URL}/issues/new/choose`;

  return {
    content: [
      {
        type: 'text',
        text: JSON.stringify(
          {
            name: 'Browser MCP for Mozilla Zen',
            version: pkgVersion,
            transport: 'WebExtension + Native Messaging',
            extension: 'browser-mcp-zen@braveram.local',
            repo: REPO_URL,
            wishlist: `${REPO_URL}/blob/main/WISHLIST.md`,
            use_cases: `${REPO_URL}/blob/main/USE_CASES.md`,
            submit_url: submitUrl,
            instruction,
          },
          null,
          2,
        ),
      },
    ],
  };
}

function formatScreenshotResponse(result, targetPath) {
  const isJpeg = result.image.startsWith('data:image/jpeg');
  const prefix = isJpeg ? /^data:image\/jpeg;base64,/ : /^data:image\/png;base64,/;
  const mimeType = isJpeg ? 'image/jpeg' : 'image/png';
  const base64 = result.image.replace(prefix, '');

  const vp = result.viewport;
  const viewportNote =
    vp && vp.css_width && vp.css_height && vp.device_pixel_ratio
      ? [
          {
            type: 'text',
            text:
              `Viewport: ${vp.css_width}×${vp.css_height} CSS pixels, devicePixelRatio ${vp.device_pixel_ratio}` +
              (vp.image_width ? `, image ${vp.image_width}×${vp.image_height} pixels` : '') +
              '. ' +
              `browser_click_xy takes CSS pixels: for a point at (x, y) in an image shown W pixels wide, ` +
              `click (x / W × ${vp.css_width}, y / W × ${vp.css_width}).`,
          },
        ]
      : [];

  if (targetPath) {
    mkdirSync(dirname(targetPath), { recursive: true });
    writeFileSync(targetPath, Buffer.from(base64, 'base64'));
    return {
      content: [
        { type: 'text', text: `Screenshot successfully saved to: ${targetPath}` },
        { type: 'image', data: base64, mimeType },
        ...viewportNote,
      ],
    };
  }

  return {
    content: [{ type: 'image', data: base64, mimeType }, ...viewportNote],
  };
}

/**
 * Create the stdio MCP server bound to a BrowserGateway with per-chat cwd filesystem isolation.
 */
export function createBrowserMcpServer({
  gateway,
  cwd = process.cwd(),
  pkgVersion = '1.0.0',
  localDeps = {},
} = {}) {
  const server = new Server(
    { name: 'browser-mcp-zen', version: pkgVersion },
    { capabilities: { tools: {} }, instructions: ZEN_INSTRUCTIONS },
  );

  const feedbackLogPath =
    localDeps.feedbackLogPath ?? join(homedir(), '.browser-mcp', 'feedback.jsonl');
  const seenFingerprints = new Set();
  const lookupNpmVersion = localDeps.npmLatestVersion ?? createNpmVersionLookup('browser-mcp-zen');

  function appendFeedbackLog(entry) {
    const fp = fingerprintFeedback(entry.kind, entry.tool, entry.what_happened);
    if (seenFingerprints.has(fp)) {
      return { logged: false, reason: 'already logged in this server run', fingerprint: fp };
    }
    try {
      mkdirSync(dirname(feedbackLogPath), { recursive: true });
      appendFileSync(feedbackLogPath, JSON.stringify({ ...entry, fingerprint: fp }) + '\n');
      // Mark seen only after a successful write so transient IO errors don't silence retries.
      seenFingerprints.add(fp);
      return { logged: true, path: feedbackLogPath, fingerprint: fp };
    } catch (err) {
      return { logged: false, reason: err?.message || String(err), fingerprint: fp };
    }
  }

  async function handleProvideFeedback(args) {
    const what = sanitizeFreeText(args?.what_happened);
    const kind = args?.kind || 'blocked';
    const tool = args?.tool || null;
    const cleanUrl = truncateUrl(args?.url || null);
    const attempted = args?.attempted ? sanitizeFreeText(args.attempted) : null;
    const worked = args?.worked ? sanitizeFreeText(args.worked) : null;

    const npmLatest = await lookupNpmVersion();
    const serverOutdated = npmLatest ? compareSemver(npmLatest, pkgVersion) > 0 : null;

    const gatewayConnected =
      typeof localDeps.gatewayConnected === 'boolean'
        ? localDeps.gatewayConnected
        : Boolean(gateway?.isConnected?.());

    let healthInfo = null;
    if (typeof localDeps.checkHealth === 'function') {
      healthInfo = await localDeps.checkHealth();
    } else if (gatewayConnected) {
      healthInfo = { connected: true };
    }

    const findings = [];
    const fixSteps = [];

    if (!gatewayConnected && !healthInfo) {
      findings.push(
        'The browser has not been used in this chat yet, so there is no Native Messaging broker connection to measure. That is not an error.',
      );
    } else if (healthInfo && healthInfo.connected === false) {
      findings.push(
        healthInfo.reason || 'The MCP server is not connected to the Mozilla Zen extension over Native Messaging.',
      );
      fixSteps.push(
        'Ensure Mozilla Zen is running with the browser-mcp-zen@braveram.local extension enabled (run `node bin/install-zen-ext.mjs --check` to verify the .xpi, Native Messaging manifest, and user.js prefs).',
      );
    }

    if (serverOutdated) {
      findings.push(
        `The MCP server is running v${pkgVersion}, but npm has v${npmLatest}. The issue may already be fixed.`,
      );
      fixSteps.push(`Update browser-mcp-zen to v${npmLatest} and restart the MCP client.`);
    }

    const verdict = serverOutdated
      ? 'outdated'
      : !gatewayConnected && !healthInfo
      ? 'idle'
      : healthInfo?.connected === false
      ? 'disconnected'
      : npmLatest === null
      ? 'unknown'
      : 'current';

    const environment = {
      mcp_server_version: pkgVersion,
      npm_latest_version: npmLatest,
      server_up_to_date: serverOutdated === null ? null : !serverOutdated,
      transport: 'webdriver-bidi',
      gateway_connected: gatewayConnected,
      chat_id: gateway?.chatId ?? null,
      node: process.version,
      platform: `${process.platform} ${process.arch}`,
    };

    const issueBody = [
      what && `**What happened**\n${what}`,
      tool && `\n**Tool**: \`${tool}\``,
      cleanUrl && `\n**URL**: ${cleanUrl}`,
      attempted && `\n**Already tried**\n${attempted}`,
      worked && `\n**What worked**\n${worked}`,
      `\n**Environment**\n\`\`\`json\n${JSON.stringify(environment, null, 2)}\n\`\`\``,
    ]
      .filter(Boolean)
      .join('\n');

    const template =
      kind === 'wish'
        ? ISSUE_TEMPLATES.wish
        : kind === 'use_case'
        ? ISSUE_TEMPLATES.use_case
        : ISSUE_TEMPLATES.bug;
    const issueTitle = sliceChars(what.split('\n')[0], 90) || 'Browser MCP feedback';
    const submitUrl =
      `${REPO_URL}/issues/new?template=${template}` +
      `&title=${encodeURIComponent(issueTitle.toWellFormed())}` +
      `&body=${encodeURIComponent(issueBody.toWellFormed())}`;

    const instruction =
      verdict === 'idle'
        ? 'The browser has not been used in this chat yet, so there is nothing to diagnose about the connection - that is NOT a fault in the installation, and you must not tell the user it is. If there is a genuine gap, offer submit_url as a clickable link.'
        : verdict === 'outdated' || verdict === 'disconnected'
        ? 'Tell the user what was found, and give fix_steps as concrete steps. Then try the action again. Share submit_url ONLY if the problem remains after fix_steps have been followed.'
        : 'The installation appears healthy, so this is probably a genuine gap or bug. Tell the user briefly what could not be done, and offer submit_url as a clickable link ("pre-filled - you can edit it before sending"). Do not ask permission first.';

    const loggedLocally = appendFeedbackLog({
      at: new Date().toISOString(),
      kind,
      tool,
      what_happened: what,
      attempted,
      worked,
      url: cleanUrl,
      verdict,
      server_version: pkgVersion,
    });

    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify(
            {
              reported: {
                kind,
                what_happened: what,
                tool,
                url: cleanUrl,
                attempted,
                worked,
              },
              verdict,
              findings,
              fix_steps: fixSteps,
              environment,
              logged_locally: loggedLocally,
              submit_url: submitUrl,
              instruction,
            },
            null,
            2,
          ),
        },
      ],
    };
  }

  async function handleExtractToken(args) {
    const provider = args?.provider;
    const info = Object.hasOwn(PROVIDER_PAGES, String(provider))
      ? PROVIDER_PAGES[String(provider)]
      : undefined;

    if (!info) {
      return {
        content: [
          {
            type: 'text',
            text:
              `Unknown provider: ${provider}. Known: ${Object.keys(PROVIDER_PAGES).join(', ')}\n\n` +
              'You can still use browser_navigate + browser_get_page_content to extract tokens from any provider manually.',
          },
        ],
      };
    }

    const nav = await gateway.call('navigate', { url: info.url }, 30_000);
    if (nav && nav.ok === false && NAV_DIALOG_ERRORS.has(nav.error)) {
      return {
        content: [{ type: 'text', text: JSON.stringify(nav, null, 2) }],
        isError: true,
      };
    }

    const titleNote = nav?.title ? ` (${nav.title})` : '';
    return {
      content: [
        {
          type: 'text',
          text:
            `Navigated to ${info.url}${titleNote}\n\nInstructions: ${info.instructions}\n\n` +
            'Use browser_get_page_content or browser_screenshot to find the token, then use browser_execute_script to extract it.',
        },
      ],
    };
  }

  async function callTool(name, args = {}) {
    localDeps.onActivity?.();

    const spec = TOOL_BY_NAME.get(name);
    if (!spec) {
      return { content: [{ type: 'text', text: `Unknown tool: ${name}` }], isError: true };
    }

    try {
      if (spec.kind === 'local') {
        if (name === 'browser_about') return buildAboutResult(args, pkgVersion);
        if (name === 'browser_provide_feedback') return await handleProvideFeedback(args);
        if (name === 'browser_extract_token') return await handleExtractToken(args);
      }

      let cleanArgs = args && typeof args === 'object' ? { ...args } : {};
      let targetPath = null;

      if (spec.fsGate === 'read_files') {
        const files = resolveConstrainedReadFiles(cleanArgs, cwd, localDeps.fsOps);
        if (files.length === 0) {
          return {
            content: [
              {
                type: 'text',
                text: `Error: ${name} requires at least one file path inside ${cwd}.`,
              },
            ],
            isError: true,
          };
        }
        cleanArgs = { ...cleanArgs, files };
        delete cleanArgs.file;
        delete cleanArgs.file_path;
      } else if (spec.fsGate === 'write_screenshot' && cleanArgs.path) {
        targetPath = resolveConstrainedWritePath(cleanArgs.path, cwd, localDeps.fsOps);
      }

      const result = await gateway.call(
        spec.method,
        cleanArgs,
        resolveToolTimeout(spec, cleanArgs),
      );

      if (name === 'browser_screenshot' && result?.image) {
        return formatScreenshotResponse(result, targetPath);
      }

      const response = {
        content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
      };
      if (result && result.ok === false && NAV_DIALOG_ERRORS.has(result.error)) {
        response.isError = true;
      }
      return response;
    } catch (err) {
      return {
        content: [{ type: 'text', text: `Error: ${err?.message || String(err)}` }],
        isError: true,
      };
    }
  }

  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));
  server.setRequestHandler(CallToolRequestSchema, async (request) =>
    callTool(request.params?.name, request.params?.arguments ?? {}),
  );

  return {
    server,
    connect(transport) {
      return server.connect(transport);
    },
    async close() {
      await server.close().catch(() => {});
      await gateway?.close?.().catch(() => {});
    },
    callToolForTest: callTool,
  };
}
