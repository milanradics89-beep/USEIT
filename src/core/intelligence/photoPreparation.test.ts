import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  normalizePickerImageAsset: vi.fn(),
}));

vi.mock('./imageNormalization', () => ({
  normalizePickerImageAsset: mocks.normalizePickerImageAsset,
}));

import type { ImagePickerAsset, ImagePickerResult } from 'expo-image-picker';
import { startHomePendingImagePickerRecovery } from './pendingImagePickerRecovery';
import { createPhotoPreparation } from './photoPreparation';
import { LANDSCAPE_JPEG_DATA_URL } from './__fixtures__/jpegFixtures';

const normalizedPhoto = {
  dataUrl: LANDSCAPE_JPEG_DATA_URL,
  width: 32,
  height: 24,
};

function setup() {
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
    fallbackDimensionSpace: 'visual',
    onBegin,
    setNotice,
    setSelectedPhoto,
  });

  return {
    photoGeneration,
    setPreparing,
    readDimensions,
    onBegin,
    setNotice,
    setSelectedPhoto,
    prepare,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

describe('the real Home photo preparation path', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.normalizePickerImageAsset.mockResolvedValue(normalizedPhoto);
  });

  it.each([1, 2, 3, 4, 5, 6, 7, 8])(
    'passes EXIF orientation %s and visual picker dimensions into normalization',
    async (orientation) => {
      const state = setup();
      const dimensions = orientation >= 5
        ? { width: 3024, height: 4032 }
        : { width: 4032, height: 3024 };

      await expect(state.prepare(
        'file:///photos/home-picker.jpg',
        dimensions.width,
        dimensions.height,
        orientation,
        'Please choose the photo again.',
      )).resolves.toBe('selected');

      expect(mocks.normalizePickerImageAsset).toHaveBeenCalledWith(
        'file:///photos/home-picker.jpg',
        dimensions.width,
        dimensions.height,
        orientation,
        expect.any(Function),
        'visual',
      );
      expect(state.onBegin).toHaveBeenCalledOnce();
      expect(state.setSelectedPhoto).toHaveBeenCalledWith(normalizedPhoto.dataUrl);
      expect(state.setPreparing).toHaveBeenNthCalledWith(1, true);
      expect(state.setPreparing).toHaveBeenLastCalledWith(false);
      expect(state.setNotice).not.toHaveBeenCalled();
      expect(state.readDimensions).not.toHaveBeenCalled();
    },
  );

  it('does not apply a late normalized image after Home reset invalidates its generation', async () => {
    const state = setup();
    const normalization = deferred<typeof normalizedPhoto>();
    mocks.normalizePickerImageAsset.mockReturnValue(normalization.promise);

    const preparing = state.prepare(
      'file:///photos/slow-picker.jpg',
      4032,
      3024,
      1,
      'Please choose the photo again.',
    );

    expect(state.setPreparing).toHaveBeenCalledWith(true);
    state.photoGeneration.current += 1;
    normalization.resolve(normalizedPhoto);
    await expect(preparing).resolves.toBe('stale');

    expect(state.setSelectedPhoto).not.toHaveBeenCalled();
    expect(state.setPreparing).toHaveBeenCalledOnce();
  });

  it('returns an explicit failure for generic recovery errors without leaking decoder details', async () => {
    const state = setup();
    mocks.normalizePickerImageAsset.mockRejectedValue(new Error('private native decoder path'));

    await expect(state.prepare(
      'file:///photos/recovered-picker.jpg',
      1200,
      900,
      6,
      'USEIT could not restore the photo selected before Android restarted the activity. Please choose it again.',
      'generic',
    )).resolves.toBe('failed');

    expect(state.setNotice).not.toHaveBeenCalled();
    expect(JSON.stringify(state.setNotice.mock.calls)).not.toContain('private native decoder path');
    expect(state.setPreparing).toHaveBeenLastCalledWith(false);
  });


  it('routes a real generic preparation failure through the recovery coordinator notice callback', async () => {
    const state = setup();
    mocks.normalizePickerImageAsset.mockRejectedValue(new Error('private native decoder path'));
    const recoveredAsset = {
      uri: 'file:///photos/recovered-picker.jpg',
      width: 1200,
      height: 900,
      type: 'image',
      exif: { Orientation: 6 },
    } as ImagePickerAsset;
    const onRecoveryError = vi.fn();

    const task = startHomePendingImagePickerRecovery({
      platform: 'android',
      photoGeneration: state.photoGeneration,
      readPendingResult: async () => ({
        canceled: false,
        assets: [recoveredAsset],
      }) as ImagePickerResult,
      prepareImage: (asset) => state.prepare(
        asset.uri,
        asset.width,
        asset.height,
        asset.exif?.Orientation,
        'USEIT could not restore the photo selected before Android restarted the activity. Please choose it again.',
        'generic',
      ),
      onError: onRecoveryError,
      onRecoveryState: vi.fn(),
    });

    await expect(task.completion).resolves.toBe('error');
    expect(onRecoveryError).toHaveBeenCalledOnce();
    expect(state.setNotice).not.toHaveBeenCalled();
    expect(state.setSelectedPhoto).not.toHaveBeenCalled();
    expect(JSON.stringify(state.setNotice.mock.calls)).not.toContain('private native decoder path');
  });

  it('preserves the allowlisted image-size error for ordinary camera/gallery selections', async () => {
    const state = setup();
    mocks.normalizePickerImageAsset.mockRejectedValue(
      new Error('This photo is too large to process. Choose a smaller image.'),
    );

    await expect(state.prepare(
      'file:///photos/large-picker.jpg',
      4032,
      3024,
      1,
      'Unable to decode this photo. Please try another image.',
    )).resolves.toBe('failed');

    expect(state.setNotice).toHaveBeenCalledWith({
      kind: 'error',
      title: 'Photo unavailable',
      description: 'This photo is too large to process. Choose a smaller image.',
    });
  });

  it('loads decoded dimensions lazily only when picker dimensions are unavailable', async () => {
    const state = setup();
    mocks.normalizePickerImageAsset.mockImplementation(async (
      _uri: string,
      _width: number,
      _height: number,
      _orientation: unknown,
      readDimensions: () => Promise<{ width: number; height: number }>,
    ) => {
      expect(await readDimensions()).toEqual({ width: 4032, height: 3024 });
      return normalizedPhoto;
    });

    await expect(state.prepare(
      'file:///photos/fallback-picker.jpg',
      0,
      0,
      6,
      'Please choose the photo again.',
    )).resolves.toBe('selected');

    expect(state.readDimensions).toHaveBeenCalledWith('file:///photos/fallback-picker.jpg');
  });
});
