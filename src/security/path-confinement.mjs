import { homedir } from 'node:os';
import { dirname, isAbsolute, resolve, sep } from 'node:path';
import { lstatSync, realpathSync, statSync } from 'node:fs';
import { PathConfinementError } from '../domain/types.mjs';

function withTrailingSep(dir) {
  return dir.endsWith(sep) ? dir : dir + sep;
}

function isInsideRoot(candidate, root) {
  return candidate === root || candidate.startsWith(withTrailingSep(root));
}

function resolveRootRealpath(cwd, realpathNative) {
  const root = resolve(cwd);
  try {
    return { root, rootReal: realpathNative(root) };
  } catch {
    return { root, rootReal: root };
  }
}

/**
 * Validate and canonicalize upload file paths (`files` > `file` > `file_path`) inside `cwd`.
 * Rejects missing files, paths escaping `cwd` via symlinks, directories, and `nlink > 1` hardlinks.
 *
 * @param {{ files?: string[], file?: string, file_path?: string }} input
 * @param {string} cwd
 * @param {{ realpathNative?: (p: string) => string, stat?: (p: string) => import('node:fs').Stats, homeDir?: () => string }=} fsOps
 * @returns {string[]}
 */
export function resolveConstrainedReadFiles(input, cwd = process.cwd(), fsOps = {}) {
  const realpathNative = fsOps.realpathNative ?? realpathSync.native;
  const stat = fsOps.stat ?? statSync;
  const homeDir = fsOps.homeDir ?? homedir;

  const rawList = Array.isArray(input?.files)
    ? input.files
    : [input?.files || input?.file || input?.file_path].filter(Boolean);

  if (!rawList.length) return [];

  const { root, rootReal } = resolveRootRealpath(cwd, realpathNative);
  const canonical = [];

  for (const raw of rawList) {
    const expanded = String(raw).replace(/^~(?=\/|$)/, homeDir());
    const joined = isAbsolute(expanded) ? expanded : withTrailingSep(root) + expanded;

    let real = null;
    try {
      real = realpathNative(joined);
    } catch {}

    const reject = (why) => {
      throw new PathConfinementError(
        `The file must be inside the working directory (${root}). "${raw}" ${why}. ` +
          'Copy the file into the working directory first if it must be uploaded.',
      );
    };

    if (!real) reject(isInsideRoot(resolve(joined), root) ? 'does not exist (or cannot be read)' : 'points outside');
    if (!isInsideRoot(real, rootReal)) reject('points outside');

    let st = null;
    try {
      st = stat(real);
    } catch {}
    if (!st || !st.isFile()) {
      reject('is not a regular file (directories are not uploaded)');
    }
    if (st.nlink > 1) {
      reject('has several names on disk (hardlink) and may point outside the working directory');
    }

    canonical.push(real);
  }

  return canonical;
}

/**
 * Validate a screenshot output path inside `cwd` before creating parent dirs or writing bytes.
 * Rejects symlink targets, `nlink > 1` hardlinks, and ancestors escaping `cwd`.
 *
 * @param {string} rawPath
 * @param {string} cwd
 * @param {{ realpathNative?: (p: string) => string, lstat?: (p: string) => import('node:fs').Stats }=} fsOps
 * @returns {string}
 */
export function resolveConstrainedWritePath(rawPath, cwd = process.cwd(), fsOps = {}) {
  const realpathNative = fsOps.realpathNative ?? realpathSync.native;
  const lstat = fsOps.lstat ?? lstatSync;

  const { root, rootReal } = resolveRootRealpath(cwd, realpathNative);
  const targetPath = resolve(root, String(rawPath));
  const lexicalInside = isInsideRoot(targetPath, root);

  const existsLstat = (p) => {
    try {
      lstat(p);
      return true;
    } catch {
      return false;
    }
  };

  let ancestor = dirname(targetPath);
  while (!existsLstat(ancestor) && dirname(ancestor) !== ancestor) {
    ancestor = dirname(ancestor);
  }

  let ancestorReal = null;
  try {
    ancestorReal = realpathNative(ancestor);
  } catch {}

  let isLink = false;
  let hasHardlinks = false;
  try {
    const st = lstat(targetPath);
    isLink = st.isSymbolicLink();
    hasHardlinks = st.nlink > 1;
  } catch {}

  if (isLink || hasHardlinks || !ancestorReal || !isInsideRoot(ancestorReal, rootReal)) {
    throw new PathConfinementError(
      `path must be inside the working directory (${root}). ` +
        (lexicalInside
          ? `"${rawPath}" points outside (through a link). Use a plain directory inside the working directory.`
          : `"${rawPath}" points outside. Use a relative path without ../.`),
    );
  }

  return targetPath;
}
