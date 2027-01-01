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
import { normalizeImageAsset, normalizePickerImageAsset, getResizeAction, resolveVisualDimensions, IMAGE_NORMALIZATION_MAX_DIMENSION } from './imageNormalization';
import { MAX_IMAGE_DATA_URL_BYTES } from './imageInput';
import { LANDSCAPE_JPEG_DATA_URL, PORTRAIT_JPEG_DATA_URL, readJpegDimensions } from './__fixtures__/jpegFixtures';

describe('image normalization resize policy', () => {
  it('uses valid JPEG fixtures whose encoded dimensions match their declared orientation', () => {
    expect(readJpegDimensions(LANDSCAPE_JPEG_DATA_URL)).toEqual({ width: 32, height: 24 });
    expect(readJpegDimensions(PORTRAIT_JPEG_DATA_URL)).toEqual({ width: 24, height: 32 });
  });
  it.each([5, 6, 7, 8])('swaps encoded axes for EXIF orientation %s', (orientation) => {
    expect(resolveVisualDimensions(4032, 3024, orientation)).toEqual({ width: 3024, height: 4032 });
  });

  it.each([5, 6, 7, 8])('preserves already-visual picker dimensions for EXIF orientation %s', (orientation) => {
    expect(resolveVisualDimensions(3024, 4032, orientation, 'visual')).toEqual({
      width: 3024,
      height: 4032,
    });
  });

  it.each([1, 2, 3, 4, undefined, '6'])('preserves or parses non-rotating EXIF orientation %s', (orientation) => {
    const result = resolveVisualDimensions(4032, 3024, orientation);
    if (orientation === '6') {
      expect(result).toEqual({ width: 3024, height: 4032 });
    } else {
      expect(result).toEqual({ width: 4032, height: 3024 });
    }
  });

  it('uses the EXIF-corrected visual axis when selecting the resize direction', async () => {
    mocks.deleteAsync.mockResolvedValue(undefined);
    const visualDimensions = resolveVisualDimensions(4032, 3024, 6);
    const saveAsync = vi.fn().mockResolvedValue({
      uri: 'file:///cache/oriented.jpg',
      width: 24,
      height: 32,
      base64: PORTRAIT_JPEG_DATA_URL.split(',')[1],
    });
    const resize = vi.fn();
    const releaseContext = vi.fn();
    const releaseImage = vi.fn();
    mocks.manipulate.mockReturnValue({
      resize,
      renderAsync: vi.fn().mockResolvedValue({ saveAsync, release: releaseImage }),
      release: releaseContext,
    } as unknown as ReturnType<typeof ImageManipulator.manipulate>);

    const result = await normalizeImageAsset(
      'file:///photos/oriented.jpg',
      visualDimensions.width,
      visualDimensions.height,
    );

    expect(visualDimensions).toEqual({ width: 3024, height: 4032 });
    expect(resize).toHaveBeenCalledWith({ height: 2048 });
    expect(result.width).toBe(24);
    expect(result.height).toBe(32);
    expect(releaseImage).toHaveBeenCalledOnce();
    expect(releaseContext).toHaveBeenCalledOnce();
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
      width: 32,
      height: 24,
      base64: LANDSCAPE_JPEG_DATA_URL.split(',')[1],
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
      dataUrl: LANDSCAPE_JPEG_DATA_URL,
      width: 32,
      height: 24,
    });
    expect(FileSystem.deleteAsync).toHaveBeenCalledWith('file:///cache/normalized.jpg', { idempotent: true });
    expect(releaseImage).toHaveBeenCalledOnce();
    expect(releaseContext).toHaveBeenCalledOnce();
  });

  it('retries oversized JPEG output at a smaller dimension and releases each native allocation', async () => {
    const oversizedUri = 'file:///cache/oversized.jpg';
    const acceptedUri = 'file:///cache/accepted.jpg';
    const oversizedSave = vi.fn().mockResolvedValue({
      uri: oversizedUri,
      width: 2048,
      height: 1536,
      base64: 'A'.repeat(MAX_IMAGE_DATA_URL_BYTES),
    });
    const oversizedImageRelease = vi.fn();
    const oversizedRender = vi.fn().mockResolvedValue({
      saveAsync: oversizedSave,
      release: oversizedImageRelease,
    });
    const oversizedResize = vi.fn();
    const oversizedContextRelease = vi.fn();
    const oversizedContext = {
      resize: oversizedResize,
      renderAsync: oversizedRender,
      release: oversizedContextRelease,
    };

    const acceptedSave = vi.fn().mockResolvedValue({
      uri: acceptedUri,
      width: 32,
      height: 24,
      base64: LANDSCAPE_JPEG_DATA_URL.split(',')[1],
    });
    const acceptedImageRelease = vi.fn();
    const acceptedRender = vi.fn().mockResolvedValue({
      saveAsync: acceptedSave,
      release: acceptedImageRelease,
    });
    const acceptedResize = vi.fn();
    const acceptedContextRelease = vi.fn();
    const acceptedContext = {
      resize: acceptedResize,
      renderAsync: acceptedRender,
      release: acceptedContextRelease,
    };

    mocks.manipulate
      .mockReturnValueOnce(oversizedContext as unknown as ReturnType<typeof ImageManipulator.manipulate>)
      .mockReturnValueOnce(acceptedContext as unknown as ReturnType<typeof ImageManipulator.manipulate>);

    const result = await normalizeImageAsset('file:///photos/large.jpg', 4032, 3024);

    expect(mocks.manipulate).toHaveBeenCalledTimes(2);
    expect(oversizedResize).toHaveBeenCalledWith({ width: 2048 });
    expect(acceptedResize).toHaveBeenCalledWith({ width: 1600 });
    expect(result).toEqual({
      dataUrl: LANDSCAPE_JPEG_DATA_URL,
      width: 32,
      height: 24,
    });
    expect(FileSystem.deleteAsync).toHaveBeenNthCalledWith(1, oversizedUri, { idempotent: true });
    expect(FileSystem.deleteAsync).toHaveBeenNthCalledWith(2, acceptedUri, { idempotent: true });
    expect(oversizedImageRelease).toHaveBeenCalledOnce();
    expect(oversizedContextRelease).toHaveBeenCalledOnce();
    expect(acceptedImageRelease).toHaveBeenCalledOnce();
    expect(acceptedContextRelease).toHaveBeenCalledOnce();
  });

  it('releases the manipulator context without rendering when source dimensions are invalid', async () => {
    const renderAsync = vi.fn();
    const releaseContext = vi.fn();
    mocks.manipulate.mockReturnValue({
      resize: vi.fn(),
      renderAsync,
      release: releaseContext,
    } as unknown as ReturnType<typeof ImageManipulator.manipulate>);

    await expect(normalizeImageAsset('file:///photos/invalid.jpg', 0, 1200))
      .rejects.toThrow('Image dimensions are unavailable.');

    expect(renderAsync).not.toHaveBeenCalled();
    expect(releaseContext).toHaveBeenCalledOnce();
    expect(FileSystem.deleteAsync).not.toHaveBeenCalled();
  });

  it('deletes the temporary file and releases native resources when JPEG encoding returns no base64', async () => {
    const releaseImage = vi.fn();
    const saveAsync = vi.fn().mockResolvedValue({
      uri: 'file:///cache/empty-output.jpg',
      width: 1600,
      height: 1200,
      base64: '',
    });
    const releaseContext = vi.fn();
    mocks.manipulate.mockReturnValue({
      resize: vi.fn(),
      renderAsync: vi.fn().mockResolvedValue({ saveAsync, release: releaseImage }),
      release: releaseContext,
    } as unknown as ReturnType<typeof ImageManipulator.manipulate>);

    await expect(normalizeImageAsset('file:///photos/source.jpg', 1600, 1200))
      .rejects.toThrow('The image could not be encoded.');

    expect(FileSystem.deleteAsync).toHaveBeenCalledWith('file:///cache/empty-output.jpg', { idempotent: true });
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
});


describe('EXIF-aware image-picker preparation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.deleteAsync.mockResolvedValue(undefined);
  });

  it.each([1, 2, 3, 4, 5, 6, 7, 8])(
    'uses already-visual picker dimensions for EXIF orientation %s without swapping them twice',
    async (orientation) => {
      const resize = vi.fn();
      const releaseImage = vi.fn();
      const releaseContext = vi.fn();
      const readDimensions = vi.fn();
      const expectedOutput = orientation >= 5
        ? { width: 24, height: 32 }
        : { width: 32, height: 24 };
      const saveAsync = vi.fn().mockResolvedValue({
        uri: 'file:///cache/picker-normalized.jpg',
        ...expectedOutput,
        base64: (orientation >= 5 ? PORTRAIT_JPEG_DATA_URL : LANDSCAPE_JPEG_DATA_URL).split(',')[1],
      });
      mocks.manipulate.mockReturnValue({
        resize,
        renderAsync: vi.fn().mockResolvedValue({
          saveAsync,
          release: releaseImage,
        }),
        release: releaseContext,
      } as unknown as ReturnType<typeof ImageManipulator.manipulate>);

      const pickerDimensions = orientation >= 5
        ? { width: 3024, height: 4032 }
        : { width: 4032, height: 3024 };

      const normalized = await normalizePickerImageAsset(
        'file:///photos/picker-photo.jpg',
        pickerDimensions.width,
        pickerDimensions.height,
        orientation,
        readDimensions,
      );

      expect(normalized.width).toBe(expectedOutput.width);
      expect(normalized.height).toBe(expectedOutput.height);
      expect(readDimensions).not.toHaveBeenCalled();
      expect(mocks.manipulate).toHaveBeenCalledWith('file:///photos/picker-photo.jpg');
      expect(resize).toHaveBeenCalledWith(
        orientation >= 5 ? { height: 2048 } : { width: 2048 },
      );
      expect(releaseImage).toHaveBeenCalledOnce();
      expect(releaseContext).toHaveBeenCalledOnce();
    },
  );

  it('uses already-visual Android Image.getSize fallback dimensions for EXIF orientation 6', async () => {
    const resize = vi.fn();
    const readDimensions = vi.fn().mockResolvedValue({ width: 4032, height: 3024 });
    mocks.manipulate.mockReturnValue({
      resize,
      renderAsync: vi.fn().mockResolvedValue({
        saveAsync: vi.fn().mockResolvedValue({
          uri: 'file:///cache/fallback-normalized.jpg',
          width: 32,
          height: 24,
          base64: LANDSCAPE_JPEG_DATA_URL.split(',')[1],
        }),
        release: vi.fn(),
      }),
      release: vi.fn(),
    } as unknown as ReturnType<typeof ImageManipulator.manipulate>);

    await normalizePickerImageAsset(
      'file:///photos/fallback-photo.jpg',
      0,
      0,
      6,
      readDimensions,
      'visual',
    );

    expect(readDimensions).toHaveBeenCalledOnce();
    expect(resize).toHaveBeenCalledWith({ width: 2048 });
  });
  it('keeps already-visual Image.getSize fallback dimensions from being swapped twice', async () => {
    const resize = vi.fn();
    const readDimensions = vi.fn().mockResolvedValue({ width: 4032, height: 3024 });
    mocks.manipulate.mockReturnValue({
      resize,
      renderAsync: vi.fn().mockResolvedValue({
        saveAsync: vi.fn().mockResolvedValue({
          uri: 'file:///cache/ios-fallback-normalized.jpg',
          width: 32,
          height: 24,
          base64: LANDSCAPE_JPEG_DATA_URL.split(',')[1],
        }),
        release: vi.fn(),
      }),
      release: vi.fn(),
    } as unknown as ReturnType<typeof ImageManipulator.manipulate>);

    await normalizePickerImageAsset(
      'file:///photos/ios-fallback-photo.jpg',
      0,
      0,
      6,
      readDimensions,
      'visual',
    );

    expect(readDimensions).toHaveBeenCalledOnce();
    expect(resize).toHaveBeenCalledWith({ width: 2048 });
  });

  it.each([5, 6, 7, 8])(
    'applies EXIF axis correction to encoded fallback dimensions for orientation %s',
    async (orientation) => {
      const resize = vi.fn();
      const readDimensions = vi.fn().mockResolvedValue({ width: 4032, height: 3024 });
      mocks.deleteAsync.mockResolvedValue(undefined);
      mocks.manipulate.mockReturnValue({
        resize,
        renderAsync: vi.fn().mockResolvedValue({
          saveAsync: vi.fn().mockResolvedValue({
            uri: 'file:///cache/encoded-fallback-normalized.jpg',
            width: 24,
            height: 32,
            base64: PORTRAIT_JPEG_DATA_URL.split(',')[1],
          }),
          release: vi.fn(),
        }),
        release: vi.fn(),
      } as unknown as ReturnType<typeof ImageManipulator.manipulate>);

      await normalizePickerImageAsset(
        'file:///photos/encoded-fallback-photo.jpg',
        0,
        0,
        orientation,
        readDimensions,
        'encoded',
      );

      expect(readDimensions).toHaveBeenCalledOnce();
      expect(resize).toHaveBeenCalledWith({ height: 2048 });
    },
  );

  it.each([5, 6, 7, 8])(
    'preserves visual fallback dimensions without a second EXIF axis swap for orientation %s',
    async (orientation) => {
      const resize = vi.fn();
      const readDimensions = vi.fn().mockResolvedValue({ width: 4032, height: 3024 });
      mocks.deleteAsync.mockResolvedValue(undefined);
      mocks.manipulate.mockReturnValue({
        resize,
        renderAsync: vi.fn().mockResolvedValue({
          saveAsync: vi.fn().mockResolvedValue({
            uri: 'file:///cache/visual-fallback-normalized.jpg',
            width: 32,
            height: 24,
            base64: LANDSCAPE_JPEG_DATA_URL.split(',')[1],
          }),
          release: vi.fn(),
        }),
        release: vi.fn(),
      } as unknown as ReturnType<typeof ImageManipulator.manipulate>);

      await normalizePickerImageAsset(
        'file:///photos/visual-fallback-photo.jpg',
        0,
        0,
        orientation,
        readDimensions,
        'visual',
      );

      expect(readDimensions).toHaveBeenCalledOnce();
      expect(resize).toHaveBeenCalledWith({ width: 2048 });
    },
  );

});
