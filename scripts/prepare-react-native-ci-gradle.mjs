import { spawnSync } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';

const FOOJAY_PLUGIN = 'org.gradle.toolchains.foojay-resolver-convention';
const FOOJAY_PLUGIN_LINE = /^([ \t]*)id\(["']org\.gradle\.toolchains\.foojay-resolver-convention["']\)\.version\(["']([^"']+)["']\)[ \t]*$/gm;

export function stripFoojayResolverPlugin(settingsContent) {
  if (typeof settingsContent !== 'string' || settingsContent.length === 0) {
    throw new TypeError('React Native Gradle settings must be a non-empty UTF-8 string.');
  }

  const matches = [...settingsContent.matchAll(FOOJAY_PLUGIN_LINE)];
  if (matches.length === 0) {
    if (settingsContent.includes(FOOJAY_PLUGIN)) {
      throw new Error('Unexpected Foojay resolver declaration; review the React Native Gradle plugin version before changing it.');
    }
    return { content: settingsContent, changed: false };
  }
  if (matches.length !== 1) {
    throw new Error(`Expected one Foojay resolver declaration, found ${matches.length}.`);
  }

  const version = matches[0][2];
  if (version !== '1.0.0') {
    throw new Error(`Unexpected Foojay resolver version ${version}; refusing to patch an unreviewed dependency.`);
  }

  const content = settingsContent.replace(
    FOOJAY_PLUGIN_LINE,
    '$1// CI uses the preinstalled JDK 17; remote toolchain provisioning is disabled.',
  );
  return { content, changed: content !== settingsContent };
}

export function updateGradleToolchainProperties(existing, javaHome) {
  if (typeof existing !== 'string') throw new TypeError('Existing Gradle properties must be a string.');
  if (typeof javaHome !== 'string' || javaHome.length === 0 || !isAbsolute(javaHome)) {
    throw new TypeError('A verified absolute JDK 17 path is required.');
  }
  if (/[\r\n,]/.test(javaHome)) throw new Error('The JDK path contains unsupported characters.');

  const properties = new Map([
    ['org.gradle.java.installations.paths', javaHome],
    ['org.gradle.java.installations.auto-detect', 'false'],
    ['org.gradle.java.installations.auto-download', 'false'],
  ]);
  const keys = new Set(properties.keys());
  const kept = existing.split(/\r?\n/).filter((line) => {
    const trimmed = line.trim();
    const separator = trimmed.indexOf('=');
    return separator < 0 || !keys.has(trimmed.slice(0, separator).trim());
  });
  const result = kept.filter((line, index) => line.length > 0 || index < kept.length - 1);
  for (const [key, value] of properties) result.push(`${key}=${value}`);
  return `${result.join('\n').replace(/\n+$/, '')}\n`;
}

export function getJavaMajorVersion(versionOutput) {
  const match = String(versionOutput).match(/version\s+"(\d+)(?:\.[^"]*)?"/i);
  if (!match) throw new Error('Unable to determine the installed Java version.');
  return Number(match[1]);
}

export async function prepareReactNativeGradle({ settingsPath, javaHome, gradlePropertiesPath }) {
  const resolvedJavaHome = resolve(javaHome);
  const javaExecutable = join(resolvedJavaHome, 'bin', 'java');
  const javaResult = spawnSync(javaExecutable, ['-version'], { encoding: 'utf8' });
  if (javaResult.error) throw javaResult.error;
  if (javaResult.status !== 0) throw new Error(`The configured JDK 17 failed with exit code ${javaResult.status}.`);
  const versionOutput = `${javaResult.stdout || ''}\n${javaResult.stderr || ''}`;
  const javaVersion = getJavaMajorVersion(versionOutput);
  if (javaVersion !== 17) {
    throw new Error(`Android CI requires the preinstalled JDK 17; found Java ${javaVersion} at ${resolvedJavaHome}.`);
  }

  const currentSettings = await readFile(settingsPath, 'utf8');
  const patched = stripFoojayResolverPlugin(currentSettings);
  if (!patched.changed) {
    throw new Error('Expected the React Native Foojay resolver to be present before the CI patch.');
  }
  await writeFile(settingsPath, patched.content, 'utf8');

  const currentProperties = await readFile(gradlePropertiesPath, 'utf8').catch((error) => {
    if (error?.code === 'ENOENT') return '';
    throw error;
  });
  const nextProperties = updateGradleToolchainProperties(currentProperties, resolvedJavaHome);
  await mkdir(dirname(gradlePropertiesPath), { recursive: true });
  await writeFile(gradlePropertiesPath, nextProperties, 'utf8');

  return { javaVersion, javaHome: resolvedJavaHome, settingsPath, gradlePropertiesPath };
}

async function main() {
  const [settingsPath, javaHome, gradlePropertiesPath] = process.argv.slice(2);
  if (!settingsPath || !javaHome || !gradlePropertiesPath) {
    throw new Error('Usage: node scripts/prepare-react-native-ci-gradle.mjs <settings.gradle.kts> <JDK17_HOME> <gradle.properties>');
  }
  const result = await prepareReactNativeGradle({ settingsPath, javaHome, gradlePropertiesPath });
  process.stdout.write(`Prepared React Native Gradle toolchains with local JDK ${result.javaVersion}; Foojay downloads disabled.\n`);
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(new URL(import.meta.url).pathname)) {
  main().catch((error) => {
    process.stderr.write(`Android CI toolchain preparation failed: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
