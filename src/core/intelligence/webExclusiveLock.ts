export type WebLockManagerLike = {
  request<T>(
    name: string,
    options: { mode: 'exclusive' },
    callback: () => Promise<T>,
  ): Promise<T>;
};

export async function runWithWebExclusiveLock<T>(
  lockManager: WebLockManagerLike | undefined,
  lockName: string,
  operation: () => Promise<T>,
): Promise<T> {
  if (!lockManager) {
    throw new Error('This browser does not support safe multi-tab analysis locking. Open USEIT in a supported browser.');
  }
  return lockManager.request(lockName, { mode: 'exclusive' }, operation);
}
