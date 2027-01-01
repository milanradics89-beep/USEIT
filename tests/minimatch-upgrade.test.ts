import { readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import { createFingerprintAsync } from '@expo/fingerprint';
import { Minimatch, minimatch } from 'minimatch';
import { describe, expect, it } from 'vitest';

const lock = JSON.parse(readFileSync(new URL('../package-lock.json', import.meta.url), 'utf8'));
const packageManifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const installedManifest = JSON.parse(readFileSync(new URL('../node_modules/minimatch/package.json', import.meta.url), 'utf8'));
const lockPackages = lock.packages as Record<string, { version?: string }>;
const resolvePackages = (name: string) => Object.entries(lockPackages)
  .filter(([path]) => path === `node_modules/${name}` || path.endsWith(`/node_modules/${name}`))
  .map(([path, pkg]) => ({ path, version: pkg.version }));
const resolvedMinimatchPackages = resolvePackages('minimatch');
const resolvedWsPackages = resolvePackages('ws');
const resolvedTerserPackages = resolvePackages('terser');
const resolvedGlobPackages = resolvePackages('glob');
const resolvedCrossSpawnPackages = resolvePackages('cross-spawn');

describe('transitive dependency security override migration', () => {
  it('pins the patched minimatch release in the manifest, installation, and every lockfile resolution', () => {
    expect(packageManifest.overrides?.minimatch).toBe('11.0.31');
    expect(lock.packages['node_modules/minimatch']?.version).toBe('11.0.31');
    expect(installedManifest.version).toBe('11.0.31');
    expect(resolvedMinimatchPackages.length).toBeGreaterThan(0);
    expect(resolvedMinimatchPackages.every(({ version }) => version === '11.0.31')).toBe(true);
  });

  it('keeps every ws and terser lockfile resolution on an audited patched release', () => {
    expect(packageManifest.overrides?.['ws@^7']).toBe('7.5.16');
    expect(packageManifest.overrides?.terser).toBe('5.51.3');

    expect(lock.packages['node_modules/ws']?.version).toBe('7.5.16');
    expect(lock.packages['node_modules/expo/node_modules/ws']?.version).toBe('8.23.4');
    expect(resolvedWsPackages.map(({ version }) => version).sort()).toEqual(['7.5.16', '8.23.4']);
    expect(resolvedTerserPackages.length).toBeGreaterThan(0);
    expect(resolvedTerserPackages.every(({ version }) => version === '5.51.3')).toBe(true);
  });

  it('pins the remaining audited transitive packages to patched releases', () => {
    for (const [name, version] of [
      ['js-yaml', '4.3.3'],
      ['node-forge', '1.5.0'],
      ['ua-parser-js', '1.0.42'],
      ['@isaacs/nonrecursive-glob-match', '1.1.14'],
    ]) {
      expect(packageManifest.overrides?.[name]).toBe(version);
      expect(lock.packages[`node_modules/${name}`]?.version).toBe(version);
    }
  });

  it('pins patched glob and cross-spawn releases in the manifest and every lockfile resolution', () => {
    expect(packageManifest.overrides?.glob).toBe('15.0.14');
    expect(packageManifest.overrides?.['cross-spawn']).toBe('7.1.1');

    expect(resolvedGlobPackages.length).toBeGreaterThan(0);
    expect(resolvedGlobPackages.every(({ version }) => version === '15.0.14')).toBe(true);
    expect(resolvedCrossSpawnPackages.length).toBeGreaterThan(0);
    expect(resolvedCrossSpawnPackages.every(({ version }) => version === '7.1.1')).toBe(true);
  });

  it('preserves globstar and brace expansion used by build tooling', () => {
    expect(minimatch('packages/mobile/src/index.ts', '**/src/*.{ts,tsx}')).toBe(true);
    expect(minimatch('packages/mobile/src/index.tsx', '**/src/*.{ts,tsx}')).toBe(true);
    expect(minimatch('packages/mobile/src/index.js', '**/src/*.{ts,tsx}')).toBe(false);
  });

  it('preserves negation and extglob matching', () => {
    expect(minimatch('src/app.ts', 'src/!(test).ts')).toBe(true);
    expect(minimatch('src/test.ts', 'src/!(test).ts')).toBe(false);
    expect(minimatch('src/generated/client.ts', '!src/generated/**')).toBe(false);
  });

  it('keeps dotfile behavior explicit and compatible with minimatch defaults', () => {
    expect(minimatch('.env', '*')).toBe(false);
    expect(minimatch('.env', '*', { dot: true })).toBe(true);
  });

  it('preserves the Minimatch class contract used by @expo/fingerprint', () => {
    const ignoredModules = new Minimatch('**/node_modules/**', { dot: true });
    const reIncludedModule = new Minimatch('!**/node_modules/keep/**', { dot: true });

    expect(ignoredModules.negate).toBe(false);
    expect(ignoredModules.match('packages/mobile/node_modules/drop/index.js')).toBe(true);
    expect(ignoredModules.match('packages/mobile/src/index.ts')).toBe(false);

    expect(reIncludedModule.negate).toBe(true);
    expect(reIncludedModule.match('packages/mobile/node_modules/keep/index.js')).toBe(false);
    expect(reIncludedModule.match('packages/mobile/node_modules/drop/index.js')).toBe(true);
  });

  it('honors node_modules ignorePaths through the SDK 57 fingerprint consumer', async () => {
    const tempRoot = await mkdtemp(join(process.cwd(), 'node_modules', '.useit-minimatch-ignore-'));
    const absolutePath = join(tempRoot, 'fingerprint-sentinel.txt');
    const filePath = relative(process.cwd(), absolutePath).split(sep).join('/');
    const extraSources = [{
      type: 'file' as const,
      filePath,
      reasons: ['minimatch 11 ignorePaths regression'],
    }];

    try {
      await writeFile(absolutePath, 'first content');
      const first = await createFingerprintAsync(process.cwd(), {
        ignorePaths: ['**/node_modules/**'],
        platforms: ['android', 'ios'],
        silent: true,
        extraSources,
      });
      const ignoredSource = first.sources.find((source) => 'filePath' in source && source.filePath === filePath);
      expect(ignoredSource?.hash).toBeNull();

      await writeFile(absolutePath, 'changed content');
      const second = await createFingerprintAsync(process.cwd(), {
        ignorePaths: ['**/node_modules/**'],
        platforms: ['android', 'ios'],
        silent: true,
        extraSources,
      });
      expect(second.hash).toBe(first.hash);
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  }, 30_000);

  it('runs the SDK 57 Expo fingerprint pipeline with minimatch 11', async () => {
    const fingerprint = await createFingerprintAsync(process.cwd(), {
      ignorePaths: ['**/node_modules/**'],
      platforms: ['android', 'ios'],
      silent: true,
    });

    expect(fingerprint.hash).toMatch(/^[a-f0-9]+$/);
    expect(fingerprint.sources.length).toBeGreaterThan(0);
  }, 30_000);
});
