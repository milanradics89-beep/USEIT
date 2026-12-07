import { describe, expect, it } from 'vitest';
import { isDirectExecution } from './is-direct-execution.mjs';

describe('isDirectExecution', () => {
  it('recognizes the matching module path as direct execution', () => {
    expect(
      isDirectExecution(
        'file:///workspace/USEIT%20repo/scripts/example.mjs',
        '/workspace/USEIT repo/scripts/example.mjs',
      ),
    ).toBe(true);
  });

  it('rejects a different entry-point path', () => {
    expect(
      isDirectExecution(
        'file:///workspace/USEIT/scripts/example.mjs',
        '/workspace/USEIT/scripts/other.mjs',
      ),
    ).toBe(false);
  });

  it('rejects an empty entry-point path', () => {
    expect(isDirectExecution('file:///workspace/USEIT/scripts/example.mjs', '')).toBe(false);
  });
});
