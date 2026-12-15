import { describe, expect, it } from 'vitest';
import { runWithWebExclusiveLock, type WebLockManagerLike } from './webExclusiveLock';

function createFakeLockManager() {
  let tail: Promise<void> = Promise.resolve();
  const calls: string[] = [];
  const manager: WebLockManagerLike = {
    async request<T>(name: string, options: { mode: 'exclusive' }, callback: () => Promise<T>): Promise<T> {
      calls.push(name + ':' + options.mode);
      const previous = tail;
      let release!: () => void;
      tail = new Promise<void>((resolve) => { release = resolve; });
      await previous;
      try {
        return await callback();
      } finally {
        release();
      }
    },
  };
  return { manager, calls };
}

describe('web analysis journal lock', () => {
  it('requires an exclusive browser lock and executes the protected operation', async () => {
    const { manager, calls } = createFakeLockManager();
    const result = await runWithWebExclusiveLock(manager, 'useit-test-lock', async () => 'locked');
    expect(result).toBe('locked');
    expect(calls).toEqual(['useit-test-lock:exclusive']);
  });

  it('serializes competing browser tabs around the shared journal', async () => {
    const { manager } = createFakeLockManager();
    const events: string[] = [];
    await Promise.all([
      runWithWebExclusiveLock(manager, 'useit-test-lock', async () => {
        events.push('first-enter');
        await Promise.resolve();
        events.push('first-exit');
      }),
      runWithWebExclusiveLock(manager, 'useit-test-lock', async () => {
        events.push('second-enter');
        events.push('second-exit');
      }),
    ]);
    expect(events).toEqual(['first-enter', 'first-exit', 'second-enter', 'second-exit']);
  });

  it('fails closed when the browser does not provide Web Locks', async () => {
    await expect(runWithWebExclusiveLock(undefined, 'useit-test-lock', async () => 'unsafe'))
      .rejects.toThrow('does not support safe multi-tab analysis locking');
  });
});
