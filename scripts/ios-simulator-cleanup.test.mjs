import { describe, expect, it, vi } from 'vitest';
import { cleanupIosSimulator } from './ios-simulator-cleanup.mjs';

describe('cleanupIosSimulator', () => {
  it('does nothing when no simulator device is available', () => {
    const runCommand = vi.fn();

    cleanupIosSimulator('', 'com.useit.app', runCommand);

    expect(runCommand).not.toHaveBeenCalled();
  });

  it('terminates the app before shutting down with bounded commands', () => {
    const runCommand = vi.fn()
      .mockReturnValueOnce({ status: 0, error: null })
      .mockReturnValueOnce({ status: 0, error: null });

    cleanupIosSimulator('simulator-udid', 'com.useit.app', runCommand);

    expect(runCommand).toHaveBeenNthCalledWith(
      1,
      'xcrun',
      ['simctl', 'terminate', 'simulator-udid', 'com.useit.app'],
      expect.objectContaining({ timeout: 5_000, killSignal: 'SIGKILL', stdio: 'ignore' }),
    );
    expect(runCommand).toHaveBeenNthCalledWith(
      2,
      'xcrun',
      ['simctl', 'shutdown', 'simulator-udid'],
      expect.objectContaining({ timeout: 5_000, killSignal: 'SIGKILL', stdio: 'ignore' }),
    );
  });

  it('continues to shutdown when app termination times out', () => {
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const runCommand = vi.fn()
      .mockReturnValueOnce({ status: null, error: { code: 'ETIMEDOUT', message: 'timed out' } })
      .mockReturnValueOnce({ status: 0, error: null });

    try {
      cleanupIosSimulator('simulator-udid', 'com.useit.app', runCommand);
      expect(runCommand).toHaveBeenCalledTimes(2);
      expect(warning).toHaveBeenCalledWith(
        'iOS simulator cleanup terminate timed out after 5000ms; continuing.',
      );
    } finally {
      warning.mockRestore();
    }
  });

  it('shuts down the simulator when the bundle identifier is unavailable', () => {
    const runCommand = vi.fn().mockReturnValue({ status: 0, error: null });

    cleanupIosSimulator('simulator-udid', '', runCommand);

    expect(runCommand).toHaveBeenCalledTimes(1);
    expect(runCommand).toHaveBeenCalledWith(
      'xcrun',
      ['simctl', 'shutdown', 'simulator-udid'],
      expect.objectContaining({ timeout: 5_000 }),
    );
  });
});
