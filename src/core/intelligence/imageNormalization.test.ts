import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  manipulate: vi.fn(),
  deleteAsync: vi.fn(),
}));

vi.mock('expo-image-manipulator', () => ({
  SaveFormat: { JPEG: 'jpeg' },
  ImageManipulator: { manipulate: mocks.manipulate },
}));

vi.mock('expo-file-system/legacy', () => ({
  deleteAsync: mocks.deleteAsync,
}));

import { ImageManipulator } from 'expo-image-manipulator';
import * as FileSystem from 'expo-file-system/legacy';
import { normalizeImageAsset, getResizeAction, resolveVisualDimensions, IMAGE_NORMALIZATION_MAX_DIMENSION } from './imageNormalization';

describe('image normalization resize policy', () => {
  it.each([5, 6, 7, 8])('swaps encoded axes for EXIF orientation %s', (orientation) => {
    expect(resolveVisualDimensions(4032, 3024, orientation)).toEqual({ width: 3024, height: 4032 });
  });

  it.each([1, 2, 3, 4, undefined, '6'])('preserves or parses non-rotating EXIF orientation %s', (orientation) => {
    const result = resolveVisualDimensions(4032, 3024, orientation);
    if (orientation === '6') {
      expect(result).toEqual({ width: 3024, height: 4032 });
    } else {
      expect(result).toEqual({ width: 4032, height: 3024 });
    }
  });

  it('rejects invalid dimensions before choosing an orientation', () => {
    expect(() => resolveVisualDimensions(0, 3024, 6)).toThrow('Image dimensions are unavailable.');
  });

  it('keeps small landscape images at their source dimensions', () => {
    expect(getResizeAction(1600, 900, IMAGE_NORMALIZATION_MAX_DIMENSION)).toBeUndefined();
  });

  it('limits oversized landscape images by width', () => {
    expect(getResizeAction(4032, 3024, IMAGE_NORMALIZATION_MAX_DIMENSION)).toEqual({ width: 2048 });
  });

  it('limits oversized portrait images by height', () => {
    expect(getResizeAction(3024, 4032, IMAGE_NORMALIZATION_MAX_DIMENSION)).toEqual({ height: 2048 });
  });

  it('does not upscale an image smaller than the selected limit', () => {
    expect(getResizeAction(720, 1280, 1600)).toBeUndefined();
  });

  it('rejects missing or invalid source dimensions', () => {
    expect(() => getResizeAction(0, 1200, 2048)).toThrow('Image dimensions are unavailable.');
    expect(() => getResizeAction(Number.NaN, 1200, 2048)).toThrow('Image dimensions are unavailable.');
  });

  it('rejects an invalid resize limit', () => {
    expect(() => getResizeAction(1200, 800, 0)).toThrow('Image resize limit is invalid.');
  });
});

describe('normalizeImageAsset', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.deleteAsync.mockResolvedValue(undefined);
  });

  it('converts a local image to bounded JPEG data and removes the temporary output', async () => {
    const saveAsync = vi.fn().mockResolvedValue({
      uri: 'file:///cache/normalized.jpg',
      width: 2048,
      height: 1536,
      base64: 'Zm9v',
    });
    const releaseImage = vi.fn();
    const renderAsync = vi.fn().mockResolvedValue({ saveAsync, release: releaseImage });
    const resize = vi.fn();
    const releaseContext = vi.fn();
    const context = { resize, renderAsync, release: releaseContext };

    mocks.manipulate.mockReturnValue(context as unknown as ReturnType<typeof ImageManipulator.manipulate>);

    const result = await normalizeImageAsset('file:///photos/source.heic', 4032, 3024);

    expect(mocks.manipulate).toHaveBeenCalledWith('file:///photos/source.heic');
    expect(resize).toHaveBeenCalledWith({ width: 2048 });
    expect(saveAsync).toHaveBeenCalledWith({
      format: 'jpeg',
      compress: 0.82,
      base64: true,
    });
    expect(result).toEqual({
      dataUrl: 'data:image/jpeg;base64,Zm9v',
      width: 2048,
      height: 1536,
    });
    expect(FileSystem.deleteAsync).toHaveBeenCalledWith('file:///cache/normalized.jpg', { idempotent: true });
    expect(releaseImage).toHaveBeenCalledOnce();
    expect(releaseContext).toHaveBeenCalledOnce();
  });

  it('rejects corrupt or undecodable source files', async () => {
    const releaseContext = vi.fn();
    const renderAsync = vi.fn().mockRejectedValue(new Error('decode failed'));
    mocks.manipulate.mockReturnValue({ resize: vi.fn(), renderAsync, release: releaseContext } as unknown as ReturnType<typeof ImageManipulator.manipulate>);

    await expect(normalizeImageAsset('file:///photos/corrupt.heic', 4032, 3024)).rejects.toThrow('decode failed');
    expect(FileSystem.deleteAsync).not.toHaveBeenCalled();
    expect(releaseContext).toHaveBeenCalledOnce();
  });

  it('retries oversized normalized output at the next smaller dimension and releases every temporary resource', async () => {
    const oversizedBase64 = 'A'.repeat(7_900_000);
    const createAttempt = (uri: string, width: number, height: number, base64: string) => {
      const saveAsync = vi.fn().mockResolvedValue({ uri, width, height, base64 });
      const releaseImage = vi.fn();
      const renderAsync = vi.fn().mockResolvedValue({ saveAsync, release: releaseImage });
      const resize = vi.fn();
      const releaseContext = vi.fn();
      const context = { resize, renderAsync, release: releaseContext };
      return { context, resize, saveAsync, releaseImage, releaseContext };
    };
    const first = createAttempt('file:///cache/oversized.jpg', 2048, 1536, oversizedBase64);
    const second = createAttempt('file:///cache/accepted.jpg', 1600, 1200, 'Zm9v');
    mocks.manipulate
      .mockReturnValueOnce(first.context as unknown as ReturnType<typeof ImageManipulator.manipulate>)
      .mockReturnValueOnce(second.context as unknown as ReturnType<typeof ImageManipulator.manipulate>);

    const result = await normalizeImageAsset('file:///photos/large.jpg', 4032, 3024);

    expect(mocks.manipulate).toHaveBeenCalledTimes(2);
    expect(first.resize).toHaveBeenCalledWith({ width: 2048 });
    expect(second.resize).toHaveBeenCalledWith({ width: 1600 });
    expect(first.saveAsync).toHaveBeenCalledWith({ format: 'jpeg', compress: 0.82, base64: true });
    expect(second.saveAsync).toHaveBeenCalledWith({ format: 'jpeg', compress: 0.82, base64: true });
    expect(result).toEqual({
      dataUrl: 'data:image/jpeg;base64,Zm9v',
      width: 1600,
      height: 1200,
    });
    expect(FileSystem.deleteAsync).toHaveBeenNthCalledWith(1, 'file:///cache/oversized.jpg', { idempotent: true });
    expect(FileSystem.deleteAsync).toHaveBeenNthCalledWith(2, 'file:///cache/accepted.jpg', { idempotent: true });
    expect(first.releaseImage).toHaveBeenCalledOnce();
    expect(first.releaseContext).toHaveBeenCalledOnce();
    expect(second.releaseImage).toHaveBeenCalledOnce();
    expect(second.releaseContext).toHaveBeenCalledOnce();
  });
  it('cleans up every temporary resource when all bounded JPEG attempts remain oversized', async () => {
    const oversizedBase64 = 'A'.repeat(7_900_000);
    const createAttempt = (uri: string, width: number, height: number) => {
      const saveAsync = vi.fn().mockResolvedValue({ uri, width, height, base64: oversizedBase64 });
      const releaseImage = vi.fn();
      const renderAsync = vi.fn().mockResolvedValue({ saveAsync, release: releaseImage });
      const resize = vi.fn();
      const releaseContext = vi.fn();
      const context = { resize, renderAsync, release: releaseContext };
      return { context, resize, releaseImage, releaseContext, uri };
    };
    const attempts = [
      createAttempt('file:///cache/oversized-2048.jpg', 2048, 1536),
      createAttempt('file:///cache/oversized-1600.jpg', 1600, 1200),
      createAttempt('file:///cache/oversized-1280.jpg', 1280, 960),
      createAttempt('file:///cache/oversized-960.jpg', 960, 720),
      createAttempt('file:///cache/oversized-720.jpg', 720, 540),
    ];
    for (const attempt of attempts) {
      mocks.manipulate.mockReturnValueOnce(attempt.context as unknown as ReturnType<typeof ImageManipulator.manipulate>);
    }

    await expect(normalizeImageAsset('file:///photos/still-too-large.jpg', 4032, 3024))
      .rejects.toThrow('This photo is too large to process.');

    expect(mocks.manipulate).toHaveBeenCalledTimes(5);
    expect(attempts.map(attempt => attempt.resize.mock.calls[0]?.[0])).toEqual([
      { width: 2048 },
      { width: 1600 },
      { width: 1280 },
      { width: 960 },
      { width: 720 },
    ]);
    for (const attempt of attempts) {
      expect(FileSystem.deleteAsync).toHaveBeenCalledWith(attempt.uri, { idempotent: true });
      expect(attempt.releaseImage).toHaveBeenCalledOnce();
      expect(attempt.releaseContext).toHaveBeenCalledOnce();
    }
    expect(FileSystem.deleteAsync).toHaveBeenCalledTimes(5);
  });


});