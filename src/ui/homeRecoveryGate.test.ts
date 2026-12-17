import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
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
  return renderToStaticMarkup(React.createElement(
    HomeRecoveryGate,
    {
      recoveryPending: state.recoveryPending,
      preparing: state.preparing,
      onCancel,
    },
    welcomeContent(state),
  ));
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
  it('blocks camera and gallery on the first Android render before passive effects run', () => {
    const state: RecoveryState = {
      recoveryPending: shouldStartPendingImagePickerRecovery('android'),
      preparing: false,
      notice: null,
    };

    const markup = renderHomeGate(state);

    expect(state.recoveryPending).toBe(true);
    expect(markup).toContain('Checking photo selection');
    expect(markup).not.toContain('camera-control');
    expect(markup).not.toContain('gallery-control');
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
    const pendingMarkup = renderHomeGate(state);
    expect(pendingMarkup).toContain('Checking photo selection');
    expect(pendingMarkup).not.toContain('camera-control');
    expect(pendingMarkup).not.toContain('gallery-control');

    nativeRead.resolve({ canceled: false, assets: [recoveredAsset] } as PendingImagePickerResult);
    await preparationStarted.promise;

    expect(state.recoveryPending).toBe(false);
    expect(state.preparing).toBe(true);
    const preparingMarkup = renderHomeGate(state);
    expect(preparingMarkup).toContain('Preparing your photo');
    expect(preparingMarkup).toContain('CANCEL');
    expect(preparingMarkup).not.toContain('Checking photo selection');
    expect(preparingMarkup).not.toContain('camera-control');
    expect(preparingMarkup).not.toContain('gallery-control');

    const cancel = vi.fn(() => {
      photoGeneration.current += 1;
      state.preparing = false;
      state.notice = null;
      selectedPhoto = null;
    });
    const preparationPanel = HomeRecoveryGate({
      recoveryPending: state.recoveryPending,
      preparing: state.preparing,
      onCancel: cancel,
      children: welcomeContent(state),
    });
    expect(preparationPanel.props.actionLabel).toBe('CANCEL');
    expect(preparationPanel.props.actionAccessibilityHint).toContain('Stops photo preparation');
    preparationPanel.props.onAction();

    expect(cancel).toHaveBeenCalledOnce();
    expect(renderHomeGate(state)).toContain('camera-control');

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
    expect(state.notice?.title).toBe('Photo could not be restored');
    const markup = renderHomeGate(state);
    expect(markup).toContain('Photo could not be restored');
    expect(markup).toContain('Please choose the photo again.');
    expect(markup).not.toContain('private native failure detail');
    expect(markup).toContain('camera-control');
    expect(markup).toContain('gallery-control');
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
    expect(renderHomeGate(state)).toContain('camera-control');
    expect(state.notice).toBeNull();
  });
});
