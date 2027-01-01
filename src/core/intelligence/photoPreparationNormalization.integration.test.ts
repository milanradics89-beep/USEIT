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
import { createPhotoPreparation } from './photoPreparation';
import { LANDSCAPE_JPEG_DATA_URL, PORTRAIT_JPEG_DATA_URL, readJpegDimensions } from './__fixtures__/jpegFixtures';

describe('Home photo preparation → EXIF-aware normalization integration', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.deleteAsync.mockResolvedValue(undefined);
  });

  it.each([1, 2, 3, 4, 5, 6, 7, 8])(
    'uses the picker visual coordinate space for EXIF orientation %s',
    async (orientation) => {
      const portrait = orientation >= 5;
      const pickerDimensions = portrait
        ? { width: 3024, height: 4032 }
        : { width: 4032, height: 3024 };
      const expectedResize = portrait ? { height: 2048 } : { width: 2048 };
      const expectedOutput = portrait
        ? { width: 24, height: 32 }
        : { width: 32, height: 24 };
      const expectedJpeg = portrait ? PORTRAIT_JPEG_DATA_URL : LANDSCAPE_JPEG_DATA_URL;
      expect(readJpegDimensions(expectedJpeg)).toEqual(expectedOutput);

      const saveAsync = vi.fn().mockResolvedValue({
        uri: `file:///cache/orientation-${orientation}.jpg`,
        ...expectedOutput,
        base64: expectedJpeg.split(',')[1],
      });
      const releaseImage = vi.fn();
      const releaseContext = vi.fn();
      const resize = vi.fn();
      mocks.manipulate.mockReturnValue({
        resize,
        renderAsync: vi.fn().mockResolvedValue({ saveAsync, release: releaseImage }),
        release: releaseContext,
      } as unknown as ReturnType<typeof ImageManipulator.manipulate>);

      const photoGeneration = { current: 0 };
      const setPreparing = vi.fn();
      const readDimensions = vi.fn().mockResolvedValue({ width: 4032, height: 3024 });
      const onBegin = vi.fn();
      const setNotice = vi.fn();
      const setSelectedPhoto = vi.fn();
      const prepare = createPhotoPreparation({
        photoGeneration,
        setPreparing,
        readDimensions,
        fallbackDimensionSpace: 'encoded',
        onBegin,
        setNotice,
        setSelectedPhoto,
      });

      await prepare(
        `file:///photos/picker-orientation-${orientation}.jpg`,
        pickerDimensions.width,
        pickerDimensions.height,
        orientation,
        'Please choose the photo again.',
      );

      expect(mocks.manipulate).toHaveBeenCalledWith(
        `file:///photos/picker-orientation-${orientation}.jpg`,
      );
      expect(resize).toHaveBeenCalledOnce();
      expect(resize).toHaveBeenCalledWith(expectedResize);
      expect(saveAsync).toHaveBeenCalledWith({
        format: 'jpeg',
        compress: 0.82,
        base64: true,
      });
      expect(setSelectedPhoto).toHaveBeenCalledWith(expectedJpeg);
      expect(readDimensions).not.toHaveBeenCalled();
      expect(setNotice).not.toHaveBeenCalled();
      expect(releaseImage).toHaveBeenCalledOnce();
      expect(releaseContext).toHaveBeenCalledOnce();
      expect(mocks.deleteAsync).toHaveBeenCalledWith(
        `file:///cache/orientation-${orientation}.jpg`,
        { idempotent: true },
      );
    },
  );

  it('applies EXIF axis correction to encoded Image.getSize fallback dimensions only', async () => {
    const saveAsync = vi.fn().mockResolvedValue({
      uri: 'file:///cache/encoded-fallback.jpg',
      width: 24,
      height: 32,
      base64: PORTRAIT_JPEG_DATA_URL.split(',')[1],
    });
    const resize = vi.fn();
    const releaseImage = vi.fn();
    const releaseContext = vi.fn();
    mocks.manipulate.mockReturnValue({
      resize,
      renderAsync: vi.fn().mockResolvedValue({ saveAsync, release: releaseImage }),
      release: releaseContext,
    } as unknown as ReturnType<typeof ImageManipulator.manipulate>);

    const readDimensions = vi.fn().mockResolvedValue({ width: 4032, height: 3024 });
    const setNotice = vi.fn();
    const setSelectedPhoto = vi.fn();
    const prepare = createPhotoPreparation({
      photoGeneration: { current: 0 },
      setPreparing: vi.fn(),
      readDimensions,
      fallbackDimensionSpace: 'encoded',
      onBegin: vi.fn(),
      setNotice,
      setSelectedPhoto,
    });

    await prepare(
      'file:///photos/encoded-fallback.jpg',
      0,
      0,
      6,
      'Please choose the photo again.',
    );

    expect(readDimensions).toHaveBeenCalledWith('file:///photos/encoded-fallback.jpg');
    expect(resize).toHaveBeenCalledWith({ height: 2048 });
    expect(setSelectedPhoto).toHaveBeenCalledWith(PORTRAIT_JPEG_DATA_URL);
    expect(setNotice).not.toHaveBeenCalled();
    expect(releaseImage).toHaveBeenCalledOnce();
    expect(releaseContext).toHaveBeenCalledOnce();
    expect(mocks.deleteAsync).toHaveBeenCalledWith(
      'file:///cache/encoded-fallback.jpg',
      { idempotent: true },
    );
  });
  it('uses visual Image.getSize dimensions for iOS EXIF fallback', async () => {
    const saveAsync = vi.fn().mockResolvedValue({
      uri: 'file:///cache/ios-visual-fallback.jpg',
      width: 32,
      height: 24,
      base64: LANDSCAPE_JPEG_DATA_URL.split(',')[1],
    });
    const resize = vi.fn();
    const releaseImage = vi.fn();
    const releaseContext = vi.fn();
    mocks.manipulate.mockReturnValue({
      resize,
      renderAsync: vi.fn().mockResolvedValue({ saveAsync, release: releaseImage }),
      release: releaseContext,
    } as unknown as ReturnType<typeof ImageManipulator.manipulate>);

    const readDimensions = vi.fn().mockResolvedValue({ width: 4032, height: 3024 });
    const setNotice = vi.fn();
    const setSelectedPhoto = vi.fn();
    const prepare = createPhotoPreparation({
      photoGeneration: { current: 0 },
      setPreparing: vi.fn(),
      readDimensions,
      fallbackDimensionSpace: 'visual',
      onBegin: vi.fn(),
      setNotice,
      setSelectedPhoto,
    });

    await prepare(
      'file:///photos/ios-visual-fallback.jpg',
      0,
      0,
      6,
      'Please choose the photo again.',
    );

    expect(resize).toHaveBeenCalledWith({ width: 2048 });
    expect(setSelectedPhoto).toHaveBeenCalledWith(LANDSCAPE_JPEG_DATA_URL);
    expect(setNotice).not.toHaveBeenCalled();
    expect(releaseImage).toHaveBeenCalledOnce();
    expect(releaseContext).toHaveBeenCalledOnce();
  });

});
