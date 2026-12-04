import { execSync } from 'node:child_process';
import { ledErDoedt, forfaedreKaede } from '../vagt.js';

export { ledErDoedt as isPidDead, forfaedreKaede as buildAncestorChain };

function defaultReadPpid(pid) {
  try {
    const out = execSync(`ps -o ppid= -p ${Number(pid)}`, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 2000,
    });
    const parsed = Number(String(out).trim());
    return Number.isFinite(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Watch ancestor PIDs (with reparenting re-check) + idle timeout + stdin EOF.
 * @param {{
 *   ppid?: number,
 *   idleTimeoutMs?: number,
 *   intervalMs?: number,
 *   onOrphaned: (reason: string) => void | Promise<void>,
 *   killFn?: (pid: number, sig: number) => void,
 *   readPpidFn?: (pid: number) => number | null,
 *   stdin?: NodeJS.ReadStream | null,
 * }} opts
 * @returns {{ touch: () => void, stop: () => void }}
 */
export function startParentWatchdog(opts) {
  const readPpid = opts.readPpidFn ?? defaultReadPpid;
  const killFn = opts.killFn ?? process.kill.bind(process);
  const intervalMs = opts.intervalMs ?? 5000;
  const idleTimeoutMs = opts.idleTimeoutMs ?? 4 * 60 * 60 * 1000;
  const startPid = opts.ppid ?? process.ppid;

  let chain = startPid > 1 ? [startPid] : [];
  try {
    const built = forfaedreKaede(startPid, readPpid).filter((x) => x > 1);
    if (built.length) chain = built;
  } catch {}

  let lastActivity = Date.now();
  let stopped = false;

  const trigger = (reason) => {
    if (stopped) return;
    stop();
    opts.onOrphaned(reason);
  };

  const parentTimer = setInterval(() => {
    if (stopped || !chain.length) return;
    const dead = chain.filter((pid) => ledErDoedt(pid, killFn));
    if (!dead.length) return;

    let fresh = [];
    try {
      fresh = forfaedreKaede(startPid, readPpid).filter((x) => x > 1 && !ledErDoedt(x, killFn));
    } catch {}

    if (fresh.length) {
      chain = fresh;
      return;
    }

    trigger(`Parent process ${dead[0]} exited`);
  }, intervalMs);
  parentTimer.unref?.();

  const idleTimer = setInterval(() => {
    if (!stopped && Date.now() - lastActivity > idleTimeoutMs) {
      trigger('Idle timeout');
    }
  }, Math.min(60_000, idleTimeoutMs));
  idleTimer.unref?.();

  const onStdinEnd = () => trigger('stdin closed');
  const stdinStream = opts.stdin === undefined ? process.stdin : opts.stdin;
  stdinStream?.on?.('end', onStdinEnd);

  function touch() {
    lastActivity = Date.now();
  }

  function stop() {
    if (stopped) return;
    stopped = true;
    clearInterval(parentTimer);
    clearInterval(idleTimer);
    stdinStream?.off?.('end', onStdinEnd);
  }

  return { touch, stop };
}
