import type { Readable } from 'node:stream';
import { refuse, type ControllerDiagnostic } from './errors.js';

export const GROUP_EXIT_WAIT_MS = 2_000;
const GROUP_POLL_MS = 15;
const STREAM_DRAIN_MS = 500;

export function killProcessGroup(pgid: number): void {
  try {
    process.kill(-pgid, 'SIGKILL');
  } catch {
    // Exact exit is confirmed by ESRCH below.
  }
}

export function processGroupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** SIGKILL the group until `kill(-pgid, 0)` reports ESRCH; a group that survives is a cleanup failure, never a success. */
export async function confirmProcessGroupGone(pgid: number, phase: ControllerDiagnostic['phase']): Promise<void> {
  const deadline = performance.now() + GROUP_EXIT_WAIT_MS;
  while (processGroupAlive(pgid)) {
    if (performance.now() >= deadline) refuse('CLEANUP_FAILED', '', phase);
    killProcessGroup(pgid);
    await new Promise<void>(resolve => {
      const timer = setTimeout(resolve, GROUP_POLL_MS);
      timer.unref();
    });
  }
}

/** After the group is gone every in-group writer is dead; give the pipe a bounded grace window to reach EOF, then destroy it. */
export function drainStream(stream: Readable | null | undefined, timeoutMs = STREAM_DRAIN_MS): Promise<void> {
  if (!stream || stream.readableEnded || stream.destroyed) return Promise.resolve();
  return new Promise<void>(resolve => {
    const done = () => {
      clearTimeout(timer);
      stream.removeListener('end', done);
      stream.removeListener('close', done);
      resolve();
    };
    const timer = setTimeout(() => {
      stream.destroy();
      done();
    }, timeoutMs);
    timer.unref();
    stream.once('end', done);
    stream.once('close', done);
  });
}
