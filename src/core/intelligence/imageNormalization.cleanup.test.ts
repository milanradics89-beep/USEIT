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

import { normalizeImageAsset } from './imageNormalization';

describe('image normalization resource cleanup', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.deleteAsync.mockResolvedValue(undefined);
  });

  it('releases the manipulation context even when the rendered image release throws', async () => {
    const releaseError = new Error('rendered image release failed');
    const releaseImage = vi.fn(() => {
      throw releaseError;
    });
    const saveAsync = vi.fn().mockResolvedValue({
      uri: 'file:///cache/normalized.jpg',
      width: 1024,
      height: 768,
      base64: 'Zm9v',
    });
    const renderAsync = vi.fn().mockResolvedValue({
      saveAsync,
      release: releaseImage,
    });
    const releaseContext = vi.fn();

    mocks.manipulate.mockReturnValue({
      resize: vi.fn(),
      renderAsync,
      release: releaseContext,
    });

    await expect(normalizeImageAsset('file:///photos/source.jpg', 1024, 768))
      .rejects.toBe(releaseError);

    expect(mocks.deleteAsync).toHaveBeenCalledWith(
      'file:///cache/normalized.jpg',
      { idempotent: true },
    );
    expect(releaseImage).toHaveBeenCalledOnce();
    expect(releaseContext).toHaveBeenCalledOnce();
  });
  it('releases rendered image and manipulation context when temporary-file deletion rejects', async () => {
    mocks.deleteAsync.mockRejectedValue(new Error('temporary file deletion failed'));
    const releaseImage = vi.fn();
    const saveAsync = vi.fn().mockResolvedValue({
      uri: 'file:///cache/normalized.jpg',
      width: 1024,
      height: 768,
      base64: 'Zm9v',
    });
    const renderAsync = vi.fn().mockResolvedValue({
      saveAsync,
      release: releaseImage,
    });
    const releaseContext = vi.fn();

    mocks.manipulate.mockReturnValue({
      resize: vi.fn(),
      renderAsync,
      release: releaseContext,
    });

    await expect(normalizeImageAsset('file:///photos/source.jpg', 1024, 768))
      .resolves.toEqual({
        dataUrl: 'data:image/jpeg;base64,Zm9v',
        width: 1024,
        height: 768,
      });

    expect(mocks.deleteAsync).toHaveBeenCalledWith(
      'file:///cache/normalized.jpg',
      { idempotent: true },
    );
    expect(releaseImage).toHaveBeenCalledOnce();
    expect(releaseContext).toHaveBeenCalledOnce();
  });
  it('releases rendered image and manipulation context when temporary-file deletion throws synchronously', async () => {
    mocks.deleteAsync.mockImplementation(() => {
      throw new Error('temporary file deletion failed synchronously');
    });
    const releaseImage = vi.fn();
    const saveAsync = vi.fn().mockResolvedValue({
      uri: 'file:///cache/normalized.jpg',
      width: 1024,
      height: 768,
      base64: 'Zm9v',
    });
    const renderAsync = vi.fn().mockResolvedValue({
      saveAsync,
      release: releaseImage,
    });
    const releaseContext = vi.fn();

    mocks.manipulate.mockReturnValue({
      resize: vi.fn(),
      renderAsync,
      release: releaseContext,
    });

    await expect(normalizeImageAsset('file:///photos/source.jpg', 1024, 768))
      .resolves.toEqual({
        dataUrl: 'data:image/jpeg;base64,Zm9v',
        width: 1024,
        height: 768,
      });

    expect(mocks.deleteAsync).toHaveBeenCalledWith(
      'file:///cache/normalized.jpg',
      { idempotent: true },
    );
    expect(releaseImage).toHaveBeenCalledOnce();
    expect(releaseContext).toHaveBeenCalledOnce();
  });

});
