#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createBrowserMcpServer } from '../src/mcp/server.mjs';
import { connectBrokerGateway, defaultBrokerPaths } from '../src/ipc/broker.mjs';
import { startParentWatchdog } from '../src/mcp/vagt.mjs';

function readPackageVersion() {
  const pkgPath = new URL('../package.json', import.meta.url);
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
  return pkg.version || '1.0.0';
}

function parseArgs(argv) {
  const opts = {
    version: false,
    socketPath: process.env.ZEN_SOCKET_PATH || undefined,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--version' || arg === '-v') {
      opts.version = true;
    } else if (arg === '--socket' && i + 1 < argv.length) {
      opts.socketPath = argv[++i];
    }
  }
  return opts;
}

async function runMcpServer(opts, pkgVersion) {
  const gateway = connectBrokerGateway({
    socketPath: opts.socketPath ?? defaultBrokerPaths().socketPath,
    userContext: process.env.ZEN_USER_CONTEXT,
  });

  let watchdog = null;
  const mcp = createBrowserMcpServer({
    gateway,
    cwd: process.cwd(),
    pkgVersion,
    localDeps: {
      onActivity: () => watchdog?.touch(),
    },
  });

  let shuttingDown = false;
  const shutdown = async (reason, code = 0) => {
    if (shuttingDown) return;
    shuttingDown = true;
    process.stderr.write(`[MCP] ${reason} - shutting down\n`);
    watchdog?.stop();
    await mcp.close();
    process.exit(code);
  };

  watchdog = startParentWatchdog({
    onOrphaned: (reason) => void shutdown(reason, 0),
  });

  process.on('SIGINT', () => void shutdown('SIGINT', 0));
  process.on('SIGTERM', () => void shutdown('SIGTERM', 0));

  const transport = new StdioServerTransport();
  await mcp.connect(transport);
}

const opts = parseArgs(process.argv.slice(2));
const pkgVersion = readPackageVersion();

if (opts.version) {
  process.stdout.write(`${pkgVersion}\n`);
  process.exit(0);
} else {
  runMcpServer(opts, pkgVersion).catch((err) => {
    process.stderr.write(`[MCP] fatal: ${err?.stack || err?.message || err}\n`);
    process.exit(1);
  });
}
