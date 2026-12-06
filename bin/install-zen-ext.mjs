#!/usr/bin/env node
import os from 'node:os';
import { join, resolve, relative, posix } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { deflateRawSync } from 'node:zlib';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';

export const EXTENSION_ID = 'browser-mcp-zen@braveram.local';
export const NATIVE_HOST_NAME = 'com.braveram.browser_mcp_zen';
export const USER_JS_START = '// >>> browser-mcp-zen >>>';
export const USER_JS_END = '// <<< browser-mcp-zen <<<';

const REQUIRED_PREFS = [
  ['extensions.experiments.enabled', true],
  ['xpinstall.signatures.required', false],
  ['extensions.autoDisableScopes', 0],
];

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function collectExtensionFiles(rootDir, currentDir = rootDir, out = []) {
  const entries = readdirSync(currentDir, { withFileTypes: true });
  for (const entry of entries) {
    const abs = join(currentDir, entry.name);
    if (entry.isDirectory()) {
      collectExtensionFiles(rootDir, abs, out);
    } else if (entry.isFile()) {
      const rel = relative(rootDir, abs).split('\\').join(posix.sep);
      out.push({ rel, abs });
    }
  }
  out.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  return out;
}

/**
 * Builds a deterministic ZIP (.xpi) buffer from an extension directory.
 * Uses fixed DOS timestamp (1980-01-01 00:00:00), sorted entries, and deflateRawSync.
 */
export function buildXpiBuffer(extensionDir) {
  const files = collectExtensionFiles(extensionDir);
  if (files.length === 0) {
    throw new Error(`No extension files found in ${extensionDir}`);
  }

  const dosTime = 0;
  const dosDate = 0x0021; // 1980-01-01
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const file of files) {
    const nameBuf = Buffer.from(file.rel, 'utf8');
    const rawBuf = readFileSync(file.abs);
    const compressedBuf = deflateRawSync(rawBuf);
    const crc = crc32(rawBuf);

    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
    local.writeUInt16LE(8, 8); // deflate
    local.writeUInt16LE(dosTime, 10);
    local.writeUInt16LE(dosDate, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressedBuf.length, 18);
    local.writeUInt32LE(rawBuf.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    nameBuf.copy(local, 30);

    localParts.push(local, compressedBuf);

    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4); // version made by
    central.writeUInt16LE(20, 6); // version needed
    central.writeUInt16LE(0x0800, 8); // UTF-8 filename flag
    central.writeUInt16LE(8, 10); // deflate
    central.writeUInt16LE(dosTime, 12);
    central.writeUInt16LE(dosDate, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compressedBuf.length, 20);
    central.writeUInt32LE(rawBuf.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30); // extra len
    central.writeUInt16LE(0, 32); // comment len
    central.writeUInt16LE(0, 34); // disk number
    central.writeUInt16LE(0, 36); // internal attrs
    central.writeUInt32LE(0, 38); // external attrs
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);

    centralParts.push(central);
    offset += local.length + compressedBuf.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDir, eocd]);
}

export function renderFencedUserJsBlock() {
  const lines = [
    USER_JS_START,
    ...REQUIRED_PREFS.map(([key, val]) => `user_pref(${JSON.stringify(key)}, ${JSON.stringify(val)});`),
    USER_JS_END,
  ];
  return lines.join('\n');
}

export function updateFencedUserJsContent(existingContent, { remove = false } = {}) {
  const startIdx = existingContent.indexOf(USER_JS_START);
  const endIdx = existingContent.indexOf(USER_JS_END);
  let base = existingContent;
  if (startIdx !== -1 && endIdx !== -1 && endIdx >= startIdx) {
    const before = existingContent.slice(0, startIdx).replace(/\n+$/, '');
    const after = existingContent.slice(endIdx + USER_JS_END.length).replace(/^\n+/, '');
    base = [before, after].filter(Boolean).join('\n\n');
  }
  if (remove) {
    return base ? `${base.replace(/\n+$/, '')}\n` : '';
  }
  const block = renderFencedUserJsBlock();
  if (!base) return `${block}\n`;
  return `${base.replace(/\n+$/, '')}\n\n${block}\n`;
}

export function buildNativeManifest({ nativeHostPath }) {
  return `${JSON.stringify(
    {
      name: NATIVE_HOST_NAME,
      description: 'Native Messaging host for browser-mcp-zen',
      path: resolve(nativeHostPath),
      type: 'stdio',
      allowed_extensions: [EXTENSION_ID],
    },
    null,
    2,
  )}\n`;
}

export function defaultNativeManifestDir() {
  return join(os.homedir(), '.mozilla', 'native-messaging-hosts');
}

export function detectDefaultZenProfile() {
  const candidates = [join(os.homedir(), '.config', 'zen'), join(os.homedir(), '.zen')];
  for (const base of candidates) {
    for (const file of ['installs.ini', 'profiles.ini']) {
      const p = join(base, file);
      if (!existsSync(p)) continue;
      const raw = readFileSync(p, 'utf8');
      for (const sec of raw.split(/\r?\n(?=\[)/)) {
        if (!sec.startsWith('[Install')) continue;
        const m = sec.match(/^Default=(.+)$/m);
        if (m) {
          const val = m[1].trim();
          const candidate = val.startsWith('/') ? val : join(base, val);
          if (existsSync(candidate)) return candidate;
        }
      }
    }
    const iniPath = join(base, 'profiles.ini');
    if (!existsSync(iniPath)) continue;
    const raw = readFileSync(iniPath, 'utf8');
    const sections = raw.split(/\r?\n(?=\[)/);
    let fallbackPath = null;
    for (const sec of sections) {
      if (!sec.startsWith('[Profile')) continue;
      const pathMatch = sec.match(/^Path=(.+)$/m);
      if (!pathMatch) continue;
      const isRel = /^IsRelative=1$/m.test(sec);
      const profPath = isRel ? join(base, pathMatch[1].trim()) : pathMatch[1].trim();
      if (/^Default=1$/m.test(sec)) return profPath;
      if (!fallbackPath) fallbackPath = profPath;
    }
    if (fallbackPath) return fallbackPath;
  }
  return null;
}

function writeIfChanged(filePath, content) {
  const nextBuf = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
  if (existsSync(filePath)) {
    const prevBuf = readFileSync(filePath);
    if (prevBuf.equals(nextBuf)) return false;
  }
  writeFileSync(filePath, nextBuf);
  return true;
}

export function installZenExtension({
  profileDir,
  nativeManifestDir = defaultNativeManifestDir(),
  extensionDir = fileURLToPath(new URL('../extension', import.meta.url)),
  nativeHostPath = fileURLToPath(new URL('./native-host.mjs', import.meta.url)),
} = {}) {
  if (!profileDir) {
    throw new Error('Zen profile directory is required (pass --profile <dir>)');
  }

  const extOutDir = join(profileDir, 'extensions');
  const xpiPath = join(extOutDir, `${EXTENSION_ID}.xpi`);
  const manifestPath = join(nativeManifestDir, `${NATIVE_HOST_NAME}.json`);
  const userJsPath = join(profileDir, 'user.js');

  mkdirSync(extOutDir, { recursive: true });
  mkdirSync(nativeManifestDir, { recursive: true });
  chmodSync(nativeHostPath, 0o755);

  const xpiChanged = writeIfChanged(xpiPath, buildXpiBuffer(extensionDir));
  const manifestChanged = writeIfChanged(manifestPath, buildNativeManifest({ nativeHostPath }));
  const existingUserJs = existsSync(userJsPath) ? readFileSync(userJsPath, 'utf8') : '';
  const nextUserJs = updateFencedUserJsContent(existingUserJs);
  const userJsChanged = writeIfChanged(userJsPath, nextUserJs);

  return {
    xpiPath,
    manifestPath,
    userJsPath,
    changed: { xpi: xpiChanged, manifest: manifestChanged, userJs: userJsChanged },
  };
}

export function checkZenExtension({
  profileDir,
  nativeManifestDir = defaultNativeManifestDir(),
  extensionDir = fileURLToPath(new URL('../extension', import.meta.url)),
  nativeHostPath = fileURLToPath(new URL('./native-host.mjs', import.meta.url)),
} = {}) {
  const xpiPath = profileDir ? join(profileDir, 'extensions', `${EXTENSION_ID}.xpi`) : null;
  const manifestPath = join(nativeManifestDir, `${NATIVE_HOST_NAME}.json`);
  const userJsPath = profileDir ? join(profileDir, 'user.js') : null;

  const expectedXpi = buildXpiBuffer(extensionDir);
  const expectedManifest = Buffer.from(buildNativeManifest({ nativeHostPath }), 'utf8');

  const xpiOk = Boolean(xpiPath && existsSync(xpiPath) && readFileSync(xpiPath).equals(expectedXpi));
  const manifestOk = existsSync(manifestPath) && readFileSync(manifestPath).equals(expectedManifest);
  const userJsOk = Boolean(
    userJsPath &&
      existsSync(userJsPath) &&
      readFileSync(userJsPath, 'utf8').includes(renderFencedUserJsBlock()),
  );

  return {
    ok: xpiOk && manifestOk && userJsOk,
    xpiOk,
    manifestOk,
    userJsOk,
    xpiPath,
    manifestPath,
    userJsPath,
  };
}

export function uninstallZenExtension({
  profileDir,
  nativeManifestDir = defaultNativeManifestDir(),
} = {}) {
  const xpiPath = profileDir ? join(profileDir, 'extensions', `${EXTENSION_ID}.xpi`) : null;
  const manifestPath = join(nativeManifestDir, `${NATIVE_HOST_NAME}.json`);
  const userJsPath = profileDir ? join(profileDir, 'user.js') : null;

  if (xpiPath && existsSync(xpiPath)) rmSync(xpiPath, { force: true });
  if (existsSync(manifestPath)) rmSync(manifestPath, { force: true });
  if (userJsPath && existsSync(userJsPath)) {
    const prev = readFileSync(userJsPath, 'utf8');
    const next = updateFencedUserJsContent(prev, { remove: true });
    if (next) {
      writeFileSync(userJsPath, next, 'utf8');
    } else {
      rmSync(userJsPath, { force: true });
    }
  }
  return { xpiPath, manifestPath, userJsPath };
}

function parseCliArgs(argv) {
  const opts = {
    profileDir: null,
    nativeManifestDir: defaultNativeManifestDir(),
    mode: 'install',
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--profile' && i + 1 < argv.length) {
      opts.profileDir = resolve(argv[++i]);
    } else if (arg === '--native-manifest-dir' && i + 1 < argv.length) {
      opts.nativeManifestDir = resolve(argv[++i]);
    } else if (arg === '--check') {
      opts.mode = 'check';
    } else if (arg === '--uninstall') {
      opts.mode = 'uninstall';
    }
  }
  if (!opts.profileDir) {
    opts.profileDir = detectDefaultZenProfile();
  }
  return opts;
}

const isMain = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.mode === 'check') {
    const status = checkZenExtension(opts);
    process.stdout.write(`${JSON.stringify(status, null, 2)}\n`);
    process.exit(status.ok ? 0 : 1);
  } else if (opts.mode === 'uninstall') {
    const res = uninstallZenExtension(opts);
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
  } else {
    const res = installZenExtension(opts);
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
  }
}
