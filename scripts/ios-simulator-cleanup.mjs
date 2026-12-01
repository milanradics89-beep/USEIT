import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const CLEANUP_TIMEOUT_MS = 5_000;

export function cleanupIosSimulator(deviceId, bundleId, runCommand = spawnSync) {
  if (typeof deviceId !== 'string' || !deviceId.trim()) return;

  const commands = [];
  if (typeof bundleId === 'string' && bundleId.trim()) {
    commands.push(['terminate', deviceId, bundleId]);
  }
  commands.push(['shutdown', deviceId]);

  for (const args of commands) {
    let result;
    try {
      result = runCommand(
        'xcrun',
        ['simctl', ...args],
        {
          encoding: 'utf8',
          stdio: 'ignore',
          timeout: CLEANUP_TIMEOUT_MS,
          killSignal: 'SIGKILL',
        },
      );
    } catch (error) {
      console.warn(`iOS simulator cleanup ${args[0]} failed: ${error.message}`);
      continue;
    }

    if (result?.error) {
      const reason = result.error.code === 'ETIMEDOUT'
        ? `timed out after ${CLEANUP_TIMEOUT_MS}ms`
        : result.error.message;
      console.warn(`iOS simulator cleanup ${args[0]} ${reason}; continuing.`);
      continue;
    }

    if (result?.status !== 0) {
      console.warn(`iOS simulator cleanup ${args[0]} exited with status ${result?.status}; continuing.`);
    }
  }
}

const isDirectExecution =
  process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isDirectExecution) {
  const [deviceId, bundleId] = process.argv.slice(2);
  cleanupIosSimulator(deviceId, bundleId);
}
