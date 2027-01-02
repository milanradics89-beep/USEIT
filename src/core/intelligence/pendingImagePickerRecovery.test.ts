import { describe, expect, it, vi } from 'vitest';
import type { ImagePickerAsset, ImagePickerErrorResult, ImagePickerResult } from 'expo-image-picker';
import {
  classifyPendingImagePickerResult,
  createPendingImagePickerResultReader,
  recoverPendingImagePickerResult,
  startHomePendingImagePickerRecovery,
} from './pendingImagePickerRecovery';

const asset = {
  uri: 'file:///cache/recovered-photo.jpg',
  width: 1200,
  height: 900,
  type: 'image',
  exif: { Orientation: 6 },
} as ImagePickerAsset;

const success = {
  canceled: false,
  assets: [asset],
} as ImagePickerResult;

describe('pending Android image-picker result recovery', () => {
  it('classifies a recovered image asset', () => {
    expect(classifyPendingImagePickerResult(success)).toEqual({ kind: 'asset', asset });
  });

  it('treats an empty response as no pending result', () => {
    expect(classifyPendingImagePickerResult(null)).toEqual({ kind: 'none' });
  });

  it('does not turn a user cancellation into an error', () => {
    expect(classifyPendingImagePickerResult({ canceled: true, assets: null })).toEqual({ kind: 'cancelled' });
  });

  it('handles native picker errors and empty success results', () => {
    const nativeError = { code: 'ERR_IMAGE_PICKER', message: 'native failure' } as ImagePickerErrorResult;
    expect(classifyPendingImagePickerResult(nativeError)).toEqual({ kind: 'error' });
    expect(classifyPendingImagePickerResult({ canceled: false, assets: [] } as unknown as ImagePickerResult)).toEqual({ kind: 'error' });
  });

  it('rejects a non-image result even if the native provider returned one', () => {
    const video = { ...asset, type: 'video' } as unknown as ImagePickerAsset;
    expect(classifyPendingImagePickerResult({ canceled: false, assets: [video] } as ImagePickerResult)).toEqual({ kind: 'error' });
  });

  it('does not query the native picker outside Android', async () => {
    const readPendingResult = vi.fn();
    const onAsset = vi.fn();
    const onError = vi.fn();

    await expect(recoverPendingImagePickerResult({
      platform: 'ios',
      readPendingResult,
      onAsset,
      onError,
    })).resolves.toBe('unsupported');

    expect(readPendingResult).not.toHaveBeenCalled();
    expect(onAsset).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  });

  it('restores a pending photo through the supplied handler', async () => {
    const onAsset = vi.fn().mockResolvedValue(undefined);
    const onError = vi.fn();

    await expect(recoverPendingImagePickerResult({
      platform: 'android',
      readPendingResult: vi.fn().mockResolvedValue(success),
      onAsset,
      onError,
    })).resolves.toBe('restored');

    expect(onAsset).toHaveBeenCalledOnce();
    expect(onAsset).toHaveBeenCalledWith(asset);
    expect(onError).not.toHaveBeenCalled();
  });

  it('reports a native error once without exposing the native message', async () => {
    const onError = vi.fn();
    await expect(recoverPendingImagePickerResult({
      platform: 'android',
      readPendingResult: vi.fn().mockResolvedValue({ code: 'ERR_IMAGE_PICKER', message: 'private native details' } as ImagePickerErrorResult),
      onAsset: vi.fn(),
      onError,
    })).resolves.toBe('error');
    expect(onError).toHaveBeenCalledOnce();
  });

  it('reports a rejected native read', async () => {
    const onError = vi.fn();
    await expect(recoverPendingImagePickerResult({
      platform: 'android',
      readPendingResult: vi.fn().mockRejectedValue(new Error('native failure')),
      onAsset: vi.fn(),
      onError,
    })).resolves.toBe('error');
    expect(onError).toHaveBeenCalledOnce();
  });

  it('returns error when recovered-image preparation reports failure', async () => {
    const onError = vi.fn();
    await expect(recoverPendingImagePickerResult({
      platform: 'android',
      readPendingResult: vi.fn().mockResolvedValue(success),
      onAsset: vi.fn().mockResolvedValue('failed'),
      onError,
    })).resolves.toBe('error');
    expect(onError).toHaveBeenCalledOnce();
  });

  it('returns stale when recovered-image preparation has been invalidated', async () => {
    const onError = vi.fn();
    await expect(recoverPendingImagePickerResult({
      platform: 'android',
      readPendingResult: vi.fn().mockResolvedValue(success),
      onAsset: vi.fn().mockResolvedValue('stale'),
      onError,
    })).resolves.toBe('stale');
    expect(onError).not.toHaveBeenCalled();
  });

  it('shares one native read when React replays the startup effect', async () => {
    const read = vi.fn().mockResolvedValue(success);
    const readOnce = createPendingImagePickerResultReader(read);

    const [first, second] = await Promise.all([readOnce(), readOnce()]);

    expect(read).toHaveBeenCalledOnce();
    expect(first).toBe(success);
    expect(second).toBe(success);
  });

  it('hands recovery ownership to the generation claimed by successful preparation', async () => {
    const photoGeneration = { current: 0 };
    const prepareImage = vi.fn(async () => {
      photoGeneration.current += 1;
      return 'selected' as const;
    });
    const onError = vi.fn();
    const onRecoveryState = vi.fn();

    const task = startHomePendingImagePickerRecovery({
      platform: 'android',
      photoGeneration,
      readPendingResult: async () => success,
      prepareImage,
      onError,
      onRecoveryState,
    });

    await expect(task.completion).resolves.toBe('restored');
    expect(prepareImage).toHaveBeenCalledWith(asset);
    expect(onError).not.toHaveBeenCalled();
    expect(onRecoveryState).toHaveBeenCalledWith(true);
    expect(onRecoveryState).toHaveBeenCalledWith(false);
  });

  it('reports a generic recovery error when preparation fails after taking ownership', async () => {
    const photoGeneration = { current: 0 };
    const prepareImage = vi.fn(async () => {
      photoGeneration.current += 1;
      return 'failed' as const;
    });
    const onError = vi.fn();

    const task = startHomePendingImagePickerRecovery({
      platform: 'android',
      photoGeneration,
      readPendingResult: async () => success,
      prepareImage,
      onError,
      onRecoveryState: vi.fn(),
    });

    await expect(task.completion).resolves.toBe('error');
    expect(prepareImage).toHaveBeenCalledWith(asset);
    expect(onError).toHaveBeenCalledOnce();
  });

  it('rejects a late recovered image when reset invalidates preparation ownership', async () => {
    const photoGeneration = { current: 0 };
    let markPreparationStarted!: () => void;
    const preparationStarted = new Promise<void>((resolve) => {
      markPreparationStarted = resolve;
    });
    let finishPreparation!: (outcome: 'selected') => void;
    const preparation = new Promise<'selected'>((resolve) => {
      finishPreparation = resolve;
    });
    const prepareImage = vi.fn(() => {
      photoGeneration.current += 1;
      markPreparationStarted();
      return preparation;
    });
    const onError = vi.fn();

    const task = startHomePendingImagePickerRecovery({
      platform: 'android',
      photoGeneration,
      readPendingResult: async () => success,
      prepareImage,
      onError,
      onRecoveryState: vi.fn(),
    });

    await preparationStarted;
    photoGeneration.current += 1;
    finishPreparation('selected');

    await expect(task.completion).resolves.toBe('stale');
    expect(onError).not.toHaveBeenCalled();
  });
});
