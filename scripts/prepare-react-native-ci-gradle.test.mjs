import { describe, expect, it } from 'vitest';
import {
  getJavaMajorVersion,
  stripFoojayResolverPlugin,
  updateGradleToolchainProperties,
} from './prepare-react-native-ci-gradle.mjs';

describe('React Native Android CI toolchain preparation', () => {
  it('removes only the pinned Foojay resolver settings plugin', () => {
    const settings = `pluginManagement {
  repositories {
    mavenCentral()
    google()
    gradlePluginPortal()
  }
}
plugins {
  id("org.gradle.toolchains.foojay-resolver-convention").version("1.0.0")
  id("com.facebook.react.settings")
}
rootProject.name = "gradle-plugin-root"
`;
    const result = stripFoojayResolverPlugin(settings);
    expect(result.changed).toBe(true);
    expect(result.content).toContain('// CI uses the preinstalled JDK 17; remote toolchain provisioning is disabled.');
    expect(result.content).toContain('id("com.facebook.react.settings")');
    expect(result.content).toContain('gradlePluginPortal()');
    expect(result.content).toContain('rootProject.name');
  });

  it('is idempotent when the upstream resolver is already absent', () => {
    const result = stripFoojayResolverPlugin('plugins { id("com.facebook.react.settings") }\n');
    expect(result).toEqual({ content: 'plugins { id("com.facebook.react.settings") }\n', changed: false });
  });

  it('fails closed when React Native changes the resolver declaration', () => {
    expect(() => stripFoojayResolverPlugin('plugins { id("org.gradle.toolchains.foojay-resolver-convention").version("1.1.0") }'))
      .toThrow('Unexpected Foojay resolver declaration');
    expect(() => stripFoojayResolverPlugin('plugins {\n  id("org.gradle.toolchains.foojay-resolver-convention").version("1.0.0")\n  id("org.gradle.toolchains.foojay-resolver-convention").version("1.0.0")\n}'))
      .toThrow('Expected one Foojay resolver declaration, found 2');
  });

  it('pins local JDK detection and disables automatic downloads without dropping unrelated properties', () => {
    const result = updateGradleToolchainProperties(
      '# keep this comment\norg.gradle.java.installations.auto-download=true\norg.gradle.jvmargs=-Xmx4g\n',
      '/opt/hostedtoolcache/Java_Temurin-Hotspot_jdk/17.0.18/x64',
    );
    expect(result).toContain('# keep this comment');
    expect(result).toContain('org.gradle.jvmargs=-Xmx4g');
    expect(result).toContain('org.gradle.java.installations.paths=/opt/hostedtoolcache/Java_Temurin-Hotspot_jdk/17.0.18/x64');
    expect(result).toContain('org.gradle.java.installations.auto-detect=false');
    expect(result).toContain('org.gradle.java.installations.auto-download=false');
    expect(result).not.toContain('auto-download=true');
  });

  it('accepts Java 17 only and rejects malformed Java version output', () => {
    expect(getJavaMajorVersion('openjdk version "17.0.18" 2026-10-20')).toBe(17);
    expect(getJavaMajorVersion('openjdk version "21.0.3" 2024-04-16')).toBe(21);
    expect(() => getJavaMajorVersion('java runtime unknown')).toThrow('Unable to determine');
    expect(() => updateGradleToolchainProperties('', 'relative/jdk')).toThrow('absolute JDK 17 path');
  });
});
