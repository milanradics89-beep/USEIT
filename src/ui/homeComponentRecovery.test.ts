import React, { act } from 'react';
import { createRoot, type TestInstance } from 'test-renderer';
import { describe, expect, it, vi } from 'vitest';
import Home from '../../app/index';
import type { ImagePickerAsset } from 'expo-image-picker';

const mocks = vi.hoisted(() => ({
  platformOS: 'android',
  getPendingResultAsync: vi.fn(),
  normalizePickerImageAsset: vi.fn(),
  addAccessibilityListener: vi.fn(() => ({ remove: vi.fn() })),
  isReduceMotionEnabled: vi.fn(() => Promise.resolve(true)),
}));

vi.mock('react-native', () => {
  class AnimatedValue {
    setValue(_value: number) {}
  }
  const animation = { start: vi.fn(), stop: vi.fn() };
  const noop = vi.fn();
  return {
    SafeAreaView: 'SafeAreaView',
    View: 'View',
    Text: 'Text',
    StyleSheet: {
      create: (styles: unknown) => styles,
      hairlineWidth: 1,
      absoluteFillObject: {},
    },
    Pressable: 'Pressable',
    Image: 'Image',
    ScrollView: 'ScrollView',
    ActivityIndicator: 'ActivityIndicator',
    Alert: { alert: noop },
    Linking: {
      openSettings: noop,
      openURL: vi.fn(async () => true),
      canOpenURL: vi.fn(async () => true),
    },
    Platform: { OS: mocks.platformOS },
    AccessibilityInfo: {
      announceForAccessibility: noop,
      addEventListener: mocks.addAccessibilityListener,
      isReduceMotionEnabled: mocks.isReduceMotionEnabled,
    },
    Animated: {
      Value: AnimatedValue,
      View: 'AnimatedView',
      parallel: vi.fn(() => animation),
      timing: vi.fn(() => animation),
    },
  };
});

vi.mock('expo-image-picker', () => ({
  getPendingResultAsync: mocks.getPendingResultAsync,
  requestCameraPermissionsAsync: vi.fn(async () => ({ granted: true, status: 'granted' })),
  requestMediaLibraryPermissionsAsync: vi.fn(async () => ({ granted: true, status: 'granted' })),
  launchCameraAsync: vi.fn(),
  launchImageLibraryAsync: vi.fn(),
  MediaType: { Images: 'images' },
  MediaTypeOptions: { Images: 'images' },
}));

vi.mock('expo-linear-gradient', () => ({ LinearGradient: 'LinearGradient' }));
vi.mock('./PhotoResult', () => ({
  PhotoComparison: 'PhotoComparison',
  PhotoResult: 'PhotoResult',
}));
vi.mock('../core/intelligence/apiClient', () => ({
  UseitApiProvider: 'UseitApiProvider',
  UseitApiError: class UseitApiError extends Error {},
  analyzeForConsumer: vi.fn(),
}));
vi.mock('../core/intelligence/imageNormalization', () => ({
  normalizePickerImageAsset: mocks.normalizePickerImageAsset,
}));

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function elementsWithLabel(root: TestInstance, label: string): TestInstance[] {
  return root.queryAll((instance) => instance.props.accessibilityLabel === label);
}

function textContent(root: TestInstance): string {
  return root.children.map((child) =>
    typeof child === 'string' ? child : textContent(child),
  ).join(' ');
}

describe('mounted Home Android picker recovery', () => {
  it('hides pickers, exposes the real CANCEL action, and ignores a late normalized photo after Home reset', async () => {
    const nativeRead = deferred<unknown>();
    const normalization = deferred<{ dataUrl: string }>();
    const normalizationStarted = deferred<void>();
    const asset = {
      uri: 'file:///cache/recovered-photo.jpg',
      width: 1200,
      height: 900,
      type: 'image',
    } as ImagePickerAsset;

    mocks.getPendingResultAsync.mockReset().mockReturnValue(nativeRead.promise);
    mocks.normalizePickerImageAsset.mockReset().mockImplementation(() => {
      normalizationStarted.resolve();
      return normalization.promise;
    });
    mocks.addAccessibilityListener.mockClear();
    mocks.isReduceMotionEnabled.mockClear();

    const root = createRoot({ textComponentTypes: ['Text'] });
    try {
      await act(async () => {
        root.render(React.createElement(Home));
      });

      expect(mocks.getPendingResultAsync).toHaveBeenCalledOnce();
      expect(elementsWithLabel(root.container, 'Take a photo')).toHaveLength(0);
      expect(elementsWithLabel(root.container, 'Choose a photo from your gallery')).toHaveLength(0);
      expect(textContent(root.container)).toContain('Checking photo selection');

      await act(async () => {
        nativeRead.resolve({ canceled: false, assets: [asset] });
        await normalizationStarted.promise;
      });

      expect(textContent(root.container)).toContain('Preparing your photo');
      expect(elementsWithLabel(root.container, 'Take a photo')).toHaveLength(0);
      expect(elementsWithLabel(root.container, 'Choose a photo from your gallery')).toHaveLength(0);

      const cancelButtons = elementsWithLabel(root.container, 'CANCEL');
      expect(cancelButtons).toHaveLength(1);
      expect(cancelButtons[0].type).toBe('Pressable');
      expect(cancelButtons[0].props.accessibilityRole).toBe('button');

      await act(async () => {
        cancelButtons[0].props.onPress();
      });

      expect(elementsWithLabel(root.container, 'Take a photo')).toHaveLength(1);
      expect(elementsWithLabel(root.container, 'Choose a photo from your gallery')).toHaveLength(1);
      expect(textContent(root.container)).toContain('Show me what');

      await act(async () => {
        normalization.resolve({ dataUrl: 'data:image/jpeg;base64,Zm9v' });
        await normalization.promise;
      });

      // The real createPhotoPreparation generation guard must discard this
      // completion after Home's real reset callback increments photoGeneration.
      expect(elementsWithLabel(root.container, 'Take a photo')).toHaveLength(1);
      expect(elementsWithLabel(root.container, 'Choose a photo from your gallery')).toHaveLength(1);
      expect(textContent(root.container)).toContain('Show me what');
      expect(textContent(root.container)).not.toContain('What should I do with this?');
      expect(mocks.normalizePickerImageAsset).toHaveBeenCalledOnce();
    } finally {
      await act(async () => {
        root.unmount();
      });
    }
  });
});
