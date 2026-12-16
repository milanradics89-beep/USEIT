import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import type { ImagePickerAsset } from 'expo-image-picker';
import {
  recoverPendingImagePickerResult,
  type PendingImagePickerResult,
} from '../core/intelligence/pendingImagePickerRecovery';
import { StatePanel } from './components';
import { HomeRecoveryGate } from './HomeRecoveryGate';

// The gate is pure presentation. Mock React Native's module boundary so this
// behavior test can inspect its React element output in Vitest's Node runtime.
vi.mock('react-native', () => ({
  AccessibilityInfo: {
    announceForAccessibility: () => undefined,
    addEventListener: () => ({ remove: () => undefined }),
    isReduceMotionEnabled: async () => false,
  },
  ActivityIndicator: 'ActivityIndicator',
  Animated: {},
  Platform: { OS: 'android' },
  Pressable: 'Pressable',
  StyleSheet: { create: (styles: unknown) => styles },
  Text: 'Text',
  View: 'View',
}));

const recoveredAsset = {
  uri: 'file:///cache/recovered-photo.jpg',
  width: 1200,
  height: 900,
  type: 'image',
} as ImagePickerAsset;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

const welcomeControls = React.createElement(
  React.Fragment,
  null,
  React.createElement('camera-control'),
  React.createElement('gallery-control'),
);

describe('Home Android recovery gate behavior', () => {
  it('does not expose camera or gallery controls while recovery is pending', () => {
    const panel = HomeRecoveryGate({
      recoveryPending: true,
      preparing: false,
      onCancel: vi.fn(),
      children: welcomeControls,
    });

    expect(panel.type).toBe(StatePanel);
    expect(panel.props.title).toBe('Checking photo selection');
    expect(panel.props.children).toBeUndefined();
  });

  it('exposes an accessible CANCEL action while a recovered photo is being prepared', () => {
    const cancel = vi.fn();
    const panel = HomeRecoveryGate({
      recoveryPending: false,
      preparing: true,
      onCancel: cancel,
      children: welcomeControls,
    });

    expect(panel.type).toBe(StatePanel);
    expect(panel.props.title).toBe('Preparing your photo');
    expect(panel.props.actionLabel).toBe('CANCEL');
    expect(panel.props.actionAccessibilityHint).toContain('Stops photo preparation');
    expect(panel.props.onAction).toBe(cancel);
    expect(panel.props.children).toBeUndefined();
  });

  it('discards a deferred Android result when CANCEL invalidates its generation', async () => {
    const pending = deferred<PendingImagePickerResult>();
    const photoGeneration = { current: 7 };
    const onAsset = vi.fn().mockResolvedValue(undefined);
    const onError = vi.fn();
    const restore = recoverPendingImagePickerResult({
      platform: 'android',
      readPendingResult: () => pending.promise,
      isCurrent: () => photoGeneration.current === 7,
      onAsset,
      onError,
    });

    const cancelPanel = HomeRecoveryGate({
      recoveryPending: false,
      preparing: true,
      onCancel: () => { photoGeneration.current += 1; },
      children: welcomeControls,
    });

    expect(cancelPanel.props.actionLabel).toBe('CANCEL');
    cancelPanel.props.onAction();

    pending.resolve({ canceled: false, assets: [recoveredAsset] } as PendingImagePickerResult);

    await expect(restore).resolves.toBe('stale');
    expect(onAsset).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  });
});
