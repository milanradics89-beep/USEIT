import React from 'react';
import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import type { ImagePickerAsset } from 'expo-image-picker';
import {
  shouldStartPendingImagePickerRecovery,
  startHomePendingImagePickerRecovery,
  type PendingImagePickerResult,
  type PendingImagePickerRecoveryOutcome,
} from '../core/intelligence/pendingImagePickerRecovery';
import { HomeRecoveryGate } from './HomeRecoveryGate';
import { StatePanel } from './components';

const homeSource = readFileSync(new URL('../../app/index.tsx', import.meta.url), 'utf8');

vi.mock('./components', async () => {
  const ReactModule = await import('react');
  return {
    StatePanel: ({
      title,
      description,
      actionLabel,
      actionAccessibilityHint,
      onAction,
    }: {
      title: string;
      description: string;
      actionLabel?: string;
      actionAccessibilityHint?: string;
      onAction?: () => void;
    }) => ReactModule.createElement(
      'section',
      { 'data-testid': 'state-panel' },
      ReactModule.createElement('h2', null, title),
      ReactModule.createElement('p', null, description),
      actionLabel && onAction
        ? ReactModule.createElement(
            'button',
            { 'aria-label': actionLabel, 'data-accessibility-hint': actionAccessibilityHint, onClick: onAction },
            actionLabel,
          )
        : null,
    ),
  };
});

const recoveredAsset = {
  uri: 'file:///cache/recovered-photo.jpg',
  width: 1200,
  height: 900,
  type: 'image',
} as ImagePickerAsset;

type RecoveryState = {
  recoveryPending: boolean;
  preparing: boolean;
  notice: { title: string; description: string } | null;
};

type GatePanelProps = {
  title?: string;
  description?: string;
  actionLabel?: string;
  actionAccessibilityHint?: string;
  onAction?: () => void;
};

function welcomeContent(state: RecoveryState) {
  return React.createElement(
    React.Fragment,
    null,
    React.createElement('button', { 'data-testid': 'camera-control' }, 'Take a photo'),
    React.createElement('button', { 'data-testid': 'gallery-control' }, 'Choose from gallery'),
    state.notice
      ? React.createElement(StatePanel, {
          kind: 'error',
          title: state.notice.title,
          description: state.notice.description,
        })
      : null,
  );
}

function renderHomeGate(state: RecoveryState, onCancel = vi.fn()) {
  return HomeRecoveryGate({
    recoveryPending: state.recoveryPending,
    preparing: state.preparing,
    onCancel,
    children: welcomeContent(state),
  });
}

function panelProps(node: React.ReactNode): GatePanelProps {
  expect(React.isValidElement(node)).toBe(true);
  return (node as React.ReactElement<GatePanelProps>).props;
}

function hasTestId(node: React.ReactNode, testId: string): boolean {
  if (Array.isArray(node)) return node.some((child) => hasTestId(child, testId));
  if (!React.isValidElement(node)) return false;
  const props = node.props as { 'data-testid'?: string; children?: React.ReactNode };
  return props['data-testid'] === testId || hasTestId(props.children, testId);
}

function findElementByType(
  node: React.ReactNode,
  type: React.ElementType,
): React.ReactElement | null {
  if (Array.isArray(node)) {
    for (const child of node) {
      const match = findElementByType(child, type);
      if (match) return match;
    }
    return null;
  }
  if (!React.isValidElement(node)) return null;
  if (node.type === type) return node;
  return findElementByType(
    (node.props as { children?: React.ReactNode }).children,
    type,
  );
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

describe('Home Android recovery gate behavior', () => {
  it('wires the actual Home picker recovery and preparation flow into the rendered gate', () => {
    expect(homeSource).toContain("import { HomeRecoveryGate } from '../src/ui/HomeRecoveryGate';");
    expect(homeSource).toContain("import { createPhotoPreparation } from '../src/core/intelligence/photoPreparation';");
    expect(homeSource).toContain('const prepareAndSelectPhoto = createPhotoPreparation({');
    expect(homeSource).toContain('useHomePendingImagePickerRecovery(photoGeneration, prepareAndSelectPhoto, setRecoveringPhoto, setNotice);');
    expect(homeSource).toContain('await prepareAndSelectPhoto(asset.uri, asset.width, asset.height, asset.exif?.Orientation, failure);');
    expect(homeSource).toContain('<HomeRecoveryGate recoveryPending={recoveryPending} preparing={preparing} onCancel={reset}>');
  });
  it('blocks camera and gallery on the first Android render before passive effects run', () => {
    const state: RecoveryState = {
      recoveryPending: shouldStartPendingImagePickerRecovery('android'),
      preparing: false,
      notice: null,
    };

    const panel = panelProps(renderHomeGate(state));

    expect(state.recoveryPending).toBe(true);
    expect(panel.title).toBe('Checking photo selection');
    expect(hasTestId(renderHomeGate(state), 'camera-control')).toBe(false);
    expect(hasTestId(renderHomeGate(state), 'gallery-control')).toBe(false);
    expect(shouldStartPendingImagePickerRecovery('ios')).toBe(false);
  });

  it('holds the gate during a deferred native read, exposes CANCEL during preparation, and rejects late selection after reset', async () => {
    const state: RecoveryState = {
      recoveryPending: shouldStartPendingImagePickerRecovery('android'),
      preparing: false,
      notice: null,
    };
    const photoGeneration = { current: 0 };
    const nativeRead = deferred<PendingImagePickerResult>();
    const normalization = deferred<void>();
    const preparationStarted = deferred<void>();
    const readPendingResult = vi.fn(() => nativeRead.promise);
    let selectedPhoto: string | null = null;

    const task = startHomePendingImagePickerRecovery({
      platform: 'android',
      photoGeneration,
      readPendingResult,
      onRecoveryState: (recovering) => { state.recoveryPending = recovering; },
      onError: () => {
        state.notice = {
          title: 'Photo could not be restored',
          description: 'Android closed USEIT while the photo picker was open. Please choose the photo again.',
        };
      },
      prepareImage: async (asset) => {
        const preparationGeneration = ++photoGeneration.current;
        state.preparing = true;
        preparationStarted.resolve();
        await normalization.promise;
        if (preparationGeneration === photoGeneration.current) {
          selectedPhoto = asset.uri;
          state.preparing = false;
        }
      },
    });

    expect(readPendingResult).toHaveBeenCalledOnce();
    const pendingPanel = panelProps(renderHomeGate(state));
    expect(pendingPanel.title).toBe('Checking photo selection');
    expect(hasTestId(renderHomeGate(state), 'camera-control')).toBe(false);
    expect(hasTestId(renderHomeGate(state), 'gallery-control')).toBe(false);

    nativeRead.resolve({ canceled: false, assets: [recoveredAsset] } as PendingImagePickerResult);
    await preparationStarted.promise;

    expect(state.recoveryPending).toBe(false);
    expect(state.preparing).toBe(true);
    const cancel = vi.fn(() => {
      photoGeneration.current += 1;
      state.preparing = false;
      state.notice = null;
      selectedPhoto = null;
    });
    const preparingPanel = panelProps(renderHomeGate(state, cancel));
    expect(preparingPanel.title).toBe('Preparing your photo');
    expect(preparingPanel.actionLabel).toBe('CANCEL');
    expect(preparingPanel.actionAccessibilityHint).toContain('Stops photo preparation');
    expect(hasTestId(renderHomeGate(state), 'camera-control')).toBe(false);
    expect(hasTestId(renderHomeGate(state), 'gallery-control')).toBe(false);
    preparingPanel.onAction?.();

    expect(cancel).toHaveBeenCalledOnce();
    expect(hasTestId(renderHomeGate(state), 'camera-control')).toBe(true);

    normalization.resolve();
    await expect(task.completion).resolves.toBe('restored');
    expect(selectedPhoto).toBeNull();
    expect(state.preparing).toBe(false);
  });

  it('releases the gate with a safe notice when the native read rejects', async () => {
    const state: RecoveryState = {
      recoveryPending: shouldStartPendingImagePickerRecovery('android'),
      preparing: false,
      notice: null,
    };
    const nativeRead = deferred<PendingImagePickerResult>();
    const task = startHomePendingImagePickerRecovery({
      platform: 'android',
      photoGeneration: { current: 0 },
      readPendingResult: () => nativeRead.promise,
      prepareImage: vi.fn(),
      onError: () => {
        state.notice = {
          title: 'Photo could not be restored',
          description: 'Android closed USEIT while the photo picker was open. Please choose the photo again.',
        };
      },
      onRecoveryState: (recovering) => { state.recoveryPending = recovering; },
    });

    nativeRead.reject(new Error('private native failure detail'));
    await expect(task.completion).resolves.toBe('error');

    expect(state.recoveryPending).toBe(false);
    const content = renderHomeGate(state);
    const noticePanel = findElementByType(content, StatePanel);
    expect(noticePanel).not.toBeNull();
    const noticeProps = (noticePanel as React.ReactElement<{
      title: string;
      description: string;
    }>).props;
    expect(noticeProps.title).toBe('Photo could not be restored');
    expect(noticeProps.description).toContain('Please choose the photo again.');
    expect(noticeProps.description).not.toContain('private native failure detail');
    expect(hasTestId(content, 'camera-control')).toBe(true);
    expect(hasTestId(content, 'gallery-control')).toBe(true);
  });

  it.each([
    { label: 'empty native result', result: null, outcome: 'no-result' },
    { label: 'user-cancelled native result', result: { canceled: true, assets: null }, outcome: 'cancelled' },
  ] satisfies Array<{
    label: string;
    result: PendingImagePickerResult;
    outcome: PendingImagePickerRecoveryOutcome;
  }>)('$label releases the gate without an error notice', async ({ result, outcome }) => {
    const state: RecoveryState = {
      recoveryPending: shouldStartPendingImagePickerRecovery('android'),
      preparing: false,
      notice: null,
    };
    const onError = vi.fn();
    const task = startHomePendingImagePickerRecovery({
      platform: 'android',
      photoGeneration: { current: 0 },
      readPendingResult: async () => result,
      prepareImage: vi.fn(),
      onError,
      onRecoveryState: (recovering) => { state.recoveryPending = recovering; },
    });

    await expect(task.completion).resolves.toBe(outcome);
    expect(state.recoveryPending).toBe(false);
    expect(onError).not.toHaveBeenCalled();
    const content = renderHomeGate(state);
    expect(hasTestId(content, 'camera-control')).toBe(true);
    expect(hasTestId(content, 'gallery-control')).toBe(true);
    expect(state.notice).toBeNull();
  });
});
